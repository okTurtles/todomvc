// Signup, login, logout and session restore.
//
// IPK and IEK are derived from the password and never stored. CSK, CEK and SAK
// are random, and their secret halves sit inside the contract, each encrypted
// with the IEK. That is what makes login work on a machine that has never seen
// the account: deriving the IEK again is enough for Chelonia to open them while
// it syncs.

import sbp from '@sbp/sbp'
import { Secret } from '@chelonia/lib/Secret'
import { encryptedIncomingData, encryptedOutgoingDataWithRawKey } from '@chelonia/lib/encryptedData'
import { blake32Hash, bytesToB64 } from '@chelonia/lib/functions'
import { isValidUsername } from '@chelonia/lib/names'
import {
  base64ToBase64url,
  boxKeyPair,
  buildRegisterSaltRequest,
  buildUpdateSaltRequestEc,
  computeCAndHc,
  decryptContractSalt,
  hash,
  hashPassword,
  randomNonce
} from '@chelonia/lib/zkpp'
import {
  CURVE25519XSALSA20POLY1305,
  EDWARDS25519SHA512BATCH,
  deriveKeyFromPassword,
  generateSalt,
  keyId,
  keygen,
  serializeKey
} from '@chelonia/crypto'
import { ChelErrorUnexpectedHttpResponseCode } from '@chelonia/lib/errors'
import type { ChelContractState } from '@chelonia/lib/types'
import { API_URL, CONTRACT_NAME } from './config.ts'
import { AuthError } from './errors.ts'
import {
  createList, currentLists, keyIdByName, loadLists, requireIdentity, retainOrSync
} from './lists.ts'
import { dropPendingWrites, loadOfflineQueue } from './offline.ts'
import { sendRequest } from './requests.ts'
import { clearSavedState, persistState, savedStateCleared, state, stopSaving } from './state.ts'
import type { ContractID } from '../types.ts'

// A password-derived or generated key, as @chelonia/crypto hands them back.
type Key = ReturnType<typeof keygen>

// The identity contract's state, with the attributes this app writes to it.
// Encrypted data on the wire is a `[keyId, ciphertext]` pair, the same shape
// the contract checks with `isRawEncryptedData`.
type EncryptedValue = [keyId: string, ciphertext: string]
type IdentityState = ChelContractState & {
  attributes?: { username?: string, encryptedDeletionToken?: EncryptedValue }
}

type Credentials = { username: string, password: string }

const DEFAULT_LIST_TITLE = 'My todos'

// A failure here is nearly always the password. An AuthError that already says
// something exact is passed through as it is.
const wrongPassword = (e: unknown): AuthError =>
  e instanceof AuthError && e.exact ? e : new AuthError('Incorrect password.', { cause: e })

// Opens the deletion token kept in the contract. Both password paths need it,
// and both have to name the same additionalData string.
const openDeletionToken = (
  identityContractID: ContractID,
  identityState: IdentityState,
  encryptedToken: EncryptedValue,
  IEK: Key
): string =>
  encryptedIncomingData(
    identityContractID, identityState, encryptedToken, NaN,
    { [keyId(IEK)]: IEK }, 'encryptedDeletionToken'
  ).valueOf() as string

// isValidUsername is the rule chel itself checks names with. The server
// rejects anything else with a 400, so check here first to give a usable
// message.
function assertUsername (username: string): void {
  if (!isValidUsername(username)) {
    throw new AuthError(
      'Usernames can use lowercase letters, numbers, hyphen and underscore, up ' +
      'to 80 characters. They cannot start or end with a hyphen or underscore, ' +
      'or use the same one twice in a row.'
    )
  }
}

// A rejected fetch means the request never got an answer. Any status, even a
// 500, means the server did answer.
async function send (path: string, init?: RequestInit): Promise<Response> {
  try {
    return await sendRequest(`${API_URL}${path}`, init)
  } catch (e) {
    throw new AuthError('Could not reach the server. Check your connection.', {
      cause: e, exact: true
    })
  }
}

async function request (path: string, init?: RequestInit): Promise<Response> {
  const response = await send(path, init)
  if (!response.ok) {
    throw new AuthError(`${init?.method ?? 'GET'} ${path} failed: ${response.status}`)
  }
  return response
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString()
})

// The zkpp helpers return raw bytes; the endpoints want base64url.
const toBase64url = (bytes: Uint8Array): string => base64ToBase64url(bytesToB64(bytes))

// Claims the username and returns the salt the keys are derived from, plus a
// token that proves the claim to POST /event. The server sees a blinded hash,
// never the password.
async function registerSalt (username: string, password: string): Promise<[string, string]> {
  const keyPair = boxKeyPair()
  const r = toBase64url(keyPair.publicKey)
  const path = `/zkpp/register/${encodeURIComponent(username)}`

  // This is where a taken username is caught: the server looks the name up
  // before it will issue a registration key.
  const challenge = await send(path, form({ b: hash(r) }))
  if (challenge.status === 409) throw new AuthError('That username is already taken.')
  if (!challenge.ok) throw new AuthError(`Could not start signup: ${challenge.status}`)

  const { p, s, sig } = await challenge.json()
  const [contractSalt, Eh, encryptionKey] =
    await buildRegisterSaltRequest(p, keyPair.secretKey, password)
  const encryptedToken = await request(path, form({ r, s, sig, Eh })).then((r) => r.text())

  return [contractSalt, decryptContractSalt(encryptionKey, encryptedToken)]
}

// Shows the server we know the password, without sending it. Login, changing
// the password and deleting the account all begin with this. `c` is the value
// both sides end up with, and the server encrypts its answer with a key
// derived from it, so only someone who finished this exchange can read it.
async function provePassword (identityContractID: ContractID, password: string) {
  const nonce = randomNonce()
  const { authSalt, s, sig } = await request(
    `/zkpp/${encodeURIComponent(identityContractID)}/auth_hash` +
    `?b=${encodeURIComponent(hash(nonce))}`
  ).then((response) => response.json())

  const [c, hc] = computeCAndHc(nonce, s, await hashPassword(password, authSalt))
  return { r: nonce, s, sig, c, hc: toBase64url(hc) }
}

// The second half of the password proof: get the contract salt back for an
// existing account, encrypted so that only a completed exchange can read it.
async function retrieveSalt (identityContractID: ContractID, password: string): Promise<string> {
  const contract = encodeURIComponent(identityContractID)
  const { c, ...proof } = await provePassword(identityContractID, password)
  const query = new URLSearchParams(proof)
  const encryptedSalt = await request(`/zkpp/${contract}/contract_hash?${query}`)
    .then((r) => r.text())

  const [contractSalt] = JSON.parse(decryptContractSalt(c, encryptedSalt))
  return contractSalt
}

// The lookup is @chelonia/lib's, and it answers null for a name nobody has.
// What stays here is telling a request that never got an answer apart from
// one the server turned down, the same way `send` does.
async function lookupUsername (username: string): Promise<ContractID | null> {
  try {
    return await sbp('chelonia/out/nameToContractID', username)
  } catch (e) {
    if (e instanceof TypeError) {
      throw new AuthError('Could not reach the server. Check your connection.', {
        cause: e, exact: true
      })
    }
    throw new AuthError('Username lookup failed.', { cause: e })
  }
}

export async function signup ({ username, password }: Credentials): Promise<ContractID> {
  assertUsername(username)
  await loggingOut
  const [contractSalt, saltRegistrationToken] = await registerSalt(username, password)

  // Re-derivable at login, so never stored.
  const IPK = await deriveKeyFromPassword(EDWARDS25519SHA512BATCH, password, contractSalt)
  const IEK = await deriveKeyFromPassword(CURVE25519XSALSA20POLY1305, password, contractSalt)
  // Slot writes are signed with the CSK and encrypted with the CEK. The SAK
  // signs the Shelter authorization header; without it every /kv request
  // fails.
  const CSK = keygen(EDWARDS25519SHA512BATCH)
  const CEK = keygen(CURVE25519XSALSA20POLY1305)
  const SAK = keygen(EDWARDS25519SHA512BATCH)
  // Lets the account delete itself later. The server keeps only the hash, and
  // the token itself sits in the contract encrypted with the IEK, so deleting
  // takes the password.
  const deletionToken = generateSalt()

  // Transient, so neither of the password-derived keys reaches the saved state.
  sbp('chelonia/storeSecretKeys', new Secret([
    { key: IPK, transient: true },
    { key: IEK, transient: true }
  ]))

  let message: { contractID: () => ContractID }
  try {
    message = await sbp('chelonia/out/registerContract', {
      contractName: CONTRACT_NAME,
      publishOptions: {
        // chel registers the username and redeems the token while it accepts
        // this first message.
        headers: {
          'shelter-namespace-registration': username,
          'shelter-salt-registration-token': saltRegistrationToken,
          'shelter-deletion-token-digest': blake32Hash(deletionToken)
        }
      },
      signingKeyId: keyId(IPK),
      actionSigningKeyId: keyId(CSK),
      actionEncryptionKeyId: keyId(CEK),
      // TODO (okTurtles/libcheloniajs#91): shorten this once @chelonia/lib has
      // a helper for building a key set.
      keys: [
        {
          id: keyId(IPK),
          name: 'ipk',
          purpose: ['sig'],
          ringLevel: 0,
          permissions: '*',
          allowedActions: '*',
          // No `content`: the secret is re-derived from the password.
          meta: { private: { transient: true } },
          data: serializeKey(IPK, false)
        },
        {
          id: keyId(IEK),
          name: 'iek',
          purpose: ['enc'],
          ringLevel: 0,
          permissions: '*',
          meta: { private: { transient: true } },
          data: serializeKey(IEK, false)
        },
        {
          id: keyId(CSK),
          name: 'csk',
          purpose: ['sig'],
          ringLevel: 1,
          permissions: '*',
          allowedActions: '*',
          // Encrypted to the IEK, which is how login recovers it.
          meta: { private: { content: encryptedOutgoingDataWithRawKey(IEK, serializeKey(CSK, true)) } },
          data: serializeKey(CSK, false)
        },
        {
          id: keyId(CEK),
          name: 'cek',
          purpose: ['enc'],
          ringLevel: 1,
          permissions: '*',
          meta: { private: { content: encryptedOutgoingDataWithRawKey(IEK, serializeKey(CEK, true)) } },
          data: serializeKey(CEK, false)
        },
        {
          id: keyId(SAK),
          name: '#sak',
          purpose: ['sak'],
          ringLevel: 0,
          // Chelonia validates all three of these for a #sak.
          permissions: [],
          allowedActions: [],
          meta: { private: { content: encryptedOutgoingDataWithRawKey(IEK, serializeKey(SAK, true)) } },
          data: serializeKey(SAK, false)
        }
      ],
      data: {
        attributes: {
          username,
          encryptedDeletionToken: encryptedOutgoingDataWithRawKey(IEK, deletionToken)
            .serialize('encryptedDeletionToken')
        }
      }
    })
  } catch (e) {
    // The publish error carries the HTTP status on `cause`.
    if (e instanceof ChelErrorUnexpectedHttpResponseCode) {
      if (e.cause === 403) throw new AuthError('Signups are disabled on this server.')
      // Someone took the name after the check in registerSalt.
      if (e.cause === 409) throw new AuthError('That username is already taken.')
      if (e.cause === 429) {
        throw new AuthError('Too many signups from this network. Try again in a while.')
      }
    }
    throw new AuthError('Could not create the account.', { cause: e })
  } finally {
    sbp('chelonia/clearTransientSecretKeys', [keyId(IPK), keyId(IEK)])
  }

  sbp('chelonia/storeSecretKeys', new Secret([{ key: CSK }, { key: CEK }, { key: SAK }]))

  const identityContractID = message.contractID()
  await sbp('chelonia/contract/retain', [identityContractID])
  await enterSession(identityContractID)
  // Todos live on a list contract, so an account with no list has nowhere to
  // put them.
  await createList(DEFAULT_LIST_TITLE)
  return identityContractID
}

export async function login ({ username, password }: Credentials): Promise<ContractID> {
  assertUsername(username)
  await loggingOut
  const identityContractID = await lookupUsername(username)
  if (!identityContractID) throw new AuthError('Incorrect username or password.')

  let IEK: Key
  try {
    const contractSalt = await retrieveSalt(identityContractID, password)
    IEK = await deriveKeyFromPassword(CURVE25519XSALSA20POLY1305, password, contractSalt)
  } catch (e) {
    console.error('[todomvc] could not prove the password', e)
    // chel answers a bad proof with a 500, so any status here just means the
    // proof failed. Only a request that got no answer is a different problem.
    if (e instanceof AuthError && e.exact) throw e
    throw new AuthError('Incorrect username or password.', { cause: e })
  }

  sbp('chelonia/storeSecretKeys', new Secret([{ key: IEK, transient: true }]))
  try {
    // Syncing is the recovery step: processing OP_CONTRACT decrypts the CSK,
    // CEK and SAK with the IEK and stores them persistently.
    await sbp('chelonia/contract/retain', [identityContractID])
    // After a password change those three are only readable from the key
    // update onwards, so the first pass could not open anything before it.
    // Go through the log once more now that they are known.
    if (state.contracts[identityContractID]?.missingDecryptionKeyIds?.length) {
      await sbp('chelonia/contract/sync', [identityContractID], { resync: true })
    }
  } finally {
    sbp('chelonia/clearTransientSecretKeys', [keyId(IEK)])
  }

  await enterSession(identityContractID)
  return identityContractID
}

export async function restoreSession (): Promise<ContractID | null> {
  const identityContractID = state.loggedIn?.identityContractID
  if (!identityContractID) return null

  // The keys are already saved, so the first SUB can carry the authorization.
  // See enterSession.
  sbp('chelonia/pubsub/setIdentity', identityContractID)
  await retainOrSync(identityContractID)
  sbp('chelonia/kv/refreshFilters')
  await loadListsAndQueue(identityContractID)
  return identityContractID
}

async function enterSession (identityContractID: ContractID): Promise<void> {
  state.loggedIn = { identityContractID }
  // Each SUB to the identity contract now carries a shelter authorization, so
  // the server can send this account its own messages (server-messages.ts).
  // Only after retain: on login, the `#sak` that signs it comes out of the
  // contract when it syncs. chelonia/reset in logout turns it off.
  sbp('chelonia/pubsub/setIdentity', identityContractID)
  // The slot's `match` reads loggedIn, which Chelonia cannot watch.
  sbp('chelonia/kv/refreshFilters')
  await sbp('chelonia/contract/wait', [identityContractID])
  await loadListsAndQueue(identityContractID)
}

// Queued writes for a list this account is not in belong to whoever used this
// browser before, so the lists have to be known first.
async function loadListsAndQueue (identityContractID: ContractID): Promise<void> {
  await loadLists(identityContractID)
  await loadOfflineQueue((contractID) => currentLists().includes(contractID))
}

export async function changePassword (
  { oldPassword, newPassword }: { oldPassword: string, newPassword: string }
): Promise<void> {
  const identityContractID = requireIdentity()
  const identityState = state[identityContractID] as IdentityState
  const contract = encodeURIComponent(identityContractID)

  // Starts with the same exchange as login. The new password's hash travels
  // encrypted with a key derived from that exchange, and the answer is the old
  // contract salt plus a one-time token, which is what lets the next message
  // swap the salts on the server.
  let oldContractSalt: string, newContractSalt: string, updateToken: string
  try {
    const { c, ...proof } = await provePassword(identityContractID, oldPassword)
    const [salt, Ea] = await buildUpdateSaltRequestEc(newPassword, c)
    newContractSalt = salt
    const encrypted = await request(
      `/zkpp/${contract}/updatePasswordHash`, form({ ...proof, Ea })
    ).then((response) => response.json())
    ;[oldContractSalt, updateToken] = JSON.parse(decryptContractSalt(c, encrypted))
  } catch (e) {
    throw wrongPassword(e)
  }

  const oldIPK = await deriveKeyFromPassword(EDWARDS25519SHA512BATCH, oldPassword, oldContractSalt)
  const oldIEK = await deriveKeyFromPassword(CURVE25519XSALSA20POLY1305, oldPassword, oldContractSalt)
  const IPK = await deriveKeyFromPassword(EDWARDS25519SHA512BATCH, newPassword, newContractSalt)
  const IEK = await deriveKeyFromPassword(CURVE25519XSALSA20POLY1305, newPassword, newContractSalt)

  // Read while the old IEK is still the current key.
  const encryptedToken = identityState.attributes?.encryptedDeletionToken
  const deletionToken = encryptedToken &&
    openDeletionToken(identityContractID, identityState, encryptedToken, oldIEK)

  sbp('chelonia/storeSecretKeys', new Secret(
    [oldIPK, oldIEK, IPK, IEK].map((key) => ({ key, transient: true }))
  ))
  try {
    // Only the two password-derived keys, IPK and IEK, are replaced. CSK, CEK
    // and SAK keep the same keys and only have their stored secrets
    // re-encrypted with the new IEK, so nothing already written to the
    // contract has to change. Each entry goes back in with its own id and
    // public half, because Chelonia matches the decrypted secret to the id.
    const keep = (name: string) => {
      const id = keyIdByName(identityState, name)
      const existing = identityState._vm.authorizedKeys[id]
      const secret = state.secretKeys[id]
      if (!existing || !secret) throw new AuthError(`Missing the ${name} key.`)
      return {
        id,
        name,
        oldKeyId: id,
        data: existing.data,
        meta: { private: { content: encryptedOutgoingDataWithRawKey(IEK, secret) } }
      }
    }
    await sbp('chelonia/out/keyUpdate', {
      contractID: identityContractID,
      contractName: CONTRACT_NAME,
      data: [
        {
          id: keyId(IPK),
          name: 'ipk',
          oldKeyId: keyId(oldIPK),
          meta: { private: { transient: true } },
          data: serializeKey(IPK, false)
        },
        {
          id: keyId(IEK),
          name: 'iek',
          oldKeyId: keyId(oldIEK),
          meta: { private: { transient: true } },
          data: serializeKey(IEK, false)
        },
        keep('csk'),
        keep('cek'),
        keep('#sak')
      ],
      signingKeyId: keyId(oldIPK),
      // The server swaps the salts while it accepts this message.
      publishOptions: { headers: { 'shelter-salt-update-token': updateToken } }
    })
    if (deletionToken) {
      await sbp('chelonia/out/actionEncrypted', {
        action: `${CONTRACT_NAME}/setDeletionToken`,
        contractID: identityContractID,
        data: {
          encryptedDeletionToken: encryptedOutgoingDataWithRawKey(IEK, deletionToken)
            .serialize('encryptedDeletionToken')
        },
        signingKeyId: keyIdByName(identityState, 'csk'),
        encryptionKeyId: keyIdByName(identityState, 'cek')
      })
    }
    await sbp('chelonia/contract/wait', [identityContractID])
  } finally {
    sbp('chelonia/clearTransientSecretKeys', [oldIPK, oldIEK, IPK, IEK].map(keyId))
  }
}

export async function deleteAccount ({ password }: { password: string }): Promise<void> {
  const identityContractID = requireIdentity()
  const identityState = state[identityContractID] as IdentityState | undefined
  const encryptedToken = identityState?.attributes?.encryptedDeletionToken
  if (!encryptedToken) {
    throw new AuthError('This account has no deletion token.')
  }

  let token: string
  try {
    const contractSalt = await retrieveSalt(identityContractID, password)
    const IEK = await deriveKeyFromPassword(CURVE25519XSALSA20POLY1305, password, contractSalt)
    token = openDeletionToken(identityContractID, identityState, encryptedToken, IEK)
  } catch (e) {
    throw wrongPassword(e)
  }

  // The server takes it from here and also deletes the lists this account
  // created. Lists it only joined belong to whoever made them.
  const [result] = await sbp('chelonia/out/deleteContract', identityContractID, {
    [identityContractID]: { token: new Secret(token) }
  })
  if (result.status === 'rejected') {
    throw new AuthError('Could not delete the account.', { cause: result.reason })
  }
  await logout()
}

// Read from the contract state rather than kept alongside the session, so
// there is one copy of it.
export function currentUsername (): string | undefined {
  const identityContractID = state.loggedIn?.identityContractID
  return identityContractID &&
    (state[identityContractID] as IdentityState | undefined)?.attributes?.username
}

// The login form shows as soon as `loggedIn` is gone, while chelonia/reset is
// still running, and the reset aborts the requests made before it ends. So a
// login or signup waits for the logout first.
let loggingOut: Promise<void> = Promise.resolve()

export function logout (): Promise<void> {
  const done = endSession()
  loggingOut = done.catch(() => {})
  return done
}

async function endSession (): Promise<void> {
  try {
    // Unsent writes cannot go out without this account's keys.
    await dropPendingWrites()
  } finally {
    // Even if dropping them failed, the session has to go. Stop saving before
    // reset churns through the state, then start again for whoever logs in
    // next.
    clearSavedState()
    await resetSession()
  }
}

async function resetSession (): Promise<void> {
  delete state.loggedIn
  delete state.serverMessages
  try {
    // Also unsubscribes, so the server stops sending this account's own
    // messages here
    await sbp('chelonia/reset', { contracts: {} })
    sbp('chelonia/kv/refreshFilters')
  } finally {
    // Even if reset failed, or the next login would save nothing.
    persistState()
  }
}

// Another tab logged out. This one still has the session in memory, so it
// ends it too. Not what is saved, which that tab already cleared: saving here
// before the reset would put the keys back. A write queued here is only in
// this tab's memory, so only this tab can drop it.
//
// A tab with no session has nothing to end, and it may be logging in, which a
// reset would break by aborting its requests.
window.addEventListener('storage', (e) => {
  if (!savedStateCleared(e) || !state.loggedIn) return
  stopSaving()
  loggingOut = dropPendingWrites()
    // Even if dropping failed, the session has to go
    .finally(resetSession)
    .catch((error) => {
      console.error('[todomvc] could not end the session another tab logged out of', error)
    })
})
