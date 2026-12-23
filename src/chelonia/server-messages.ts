// Messages the server sends the logged-in account itself, like a warning that
// its credits are running out. The server only sends them over a connection
// that proved it belongs to this account, which auth.ts sets up with
// `chelonia/pubsub/setIdentity`.

import sbp from '@sbp/sbp'
import { PUBSUB_SERVER_MESSAGE, SERVER_MESSAGE_CODE } from '@chelonia/lib/pubsub'
import type { ServerMessage } from '@chelonia/lib/pubsub'
import { state } from './state.ts'
import type { ContractID } from '../types.ts'

const NO_MESSAGES: readonly ServerMessage[] = Object.freeze([])

// Kept in the saved state until dismissed: the server sends each one once, so
// a reload must not lose it.
export const serverMessages = (): readonly ServerMessage[] => state.serverMessages ?? NO_MESSAGES

// A code is ours to put into words. A text was written by the server's admin
// and is shown as it is, never as HTML.
export function serverMessageText (message: ServerMessage): string {
  if ('text' in message) return message.text
  if (message.code === SERVER_MESSAGE_CODE.RUNNING_OUT_OF_CREDITS) {
    return 'You are running out of credits and if you do not refill soon, your data is at risk of deletion.'
  }
  // More codes may come later
  return 'You have a new message from the server.'
}

// The same code, or the same text, is the same message. Not the words on
// screen: every code this app does not know yet shows the same ones.
export function serverMessageKey (message: ServerMessage): string {
  return 'text' in message ? `text:${message.text}` : `code:${message.code}`
}

// Each window keeps its own copy of the state and saves all of it. So a message
// only this window got would be lost with the next save of another one, and one
// dismissed here would come back. The windows tell each other instead, and say
// for which account, since they can be on different ones.
type WindowUpdate = { shown: ServerMessage } | { dismissed: string } | { loggedIn: true }
const windows = new BroadcastChannel('todomvc/server-messages')

function tellWindows (update: WindowUpdate): void {
  const account = state.loggedIn?.identityContractID
  if (account) windows.postMessage({ account, ...update })
}

function show (message: ServerMessage): void {
  // The credit warning comes again as the credits keep running low. Once on
  // screen is enough.
  const key = serverMessageKey(message)
  if (serverMessages().some((shown) => serverMessageKey(shown) === key)) return
  state.serverMessages = [...serverMessages(), message]
}

function drop (key: string): void {
  const shown = serverMessages()
  const kept = shown.filter((message) => serverMessageKey(message) !== key)
  if (kept.length !== shown.length) state.serverMessages = kept
}

export function watchServerMessages (): void {
  windows.onmessage = ({ data }: MessageEvent<WindowUpdate & { account: ContractID }>) => {
    if (data.account !== state.loggedIn?.identityContractID) return
    if ('shown' in data) show(data.shown)
    else if ('dismissed' in data) drop(data.dismissed)
    // Copied, because what comes out of the reactive state cannot be posted
    else for (const message of serverMessages()) tellWindows({ shown: { ...message } })
  }
  sbp('okTurtles.events/on', PUBSUB_SERVER_MESSAGE, (_client: unknown, message: ServerMessage) => {
    // One that comes in while logging out is not for whoever logs in next
    if (!state.loggedIn) return
    show(message)
    tellWindows({ shown: message })
  })
}

// For a login. The server does not send again what another window already has,
// so that window answers with the messages it still shows.
export const askWindowsForMessages = (): void => tellWindows({ loggedIn: true })

export function dismissServerMessage (message: ServerMessage): void {
  const key = serverMessageKey(message)
  drop(key)
  tellWindows({ dismissed: key })
}
