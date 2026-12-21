// Messages the server sends an account itself, like the warning that its
// credits are running out. The server only sends them to a socket that showed
// it is that account, so the first test checks the app does that. In the
// second, the server sends one from its dashboard. The others hand the app
// messages exactly as the server sends them.

import { expect, test } from '@playwright/test'
import type { APIRequestContext, Page, WebSocketRoute } from '@playwright/test'
import { addTodo, login, signup, titles } from './helpers.ts'
import { DASHBOARD_PASSWORD, DASHBOARD_PORT } from './ports.ts'

const CREDITS = 'You are running out of credits and if you do not refill soon, ' +
  'your data is at risk of deletion.'
const UNKNOWN = 'You have a new message from the server.'

type Sub = { channelID: string, authorization?: string }

// Every SUB (or UNSUB) the page sends, on any socket it opens
function watchSubs (page: Page, type = 'sub'): Sub[] {
  const subs: Sub[] = []
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      const message = JSON.parse(String(payload))
      if (message.type === type) subs.push(message)
    })
  })
  return subs
}

const identityOf = (page: Page): Promise<string | undefined> => page.evaluate(() =>
  JSON.parse(localStorage.getItem('todomvc/chelonia-state') ?? '{}').loggedIn?.identityContractID)

test('the app tells the server which account is logged in', async ({ page }) => {
  const subs = watchSubs(page)
  // Contracts whose SUB carried an authorization
  const authorized = () => [...new Set(subs.filter((sub) => sub.authorization).map((sub) => sub.channelID))]

  const username = await signup(page)
  await expect.poll(() => identityOf(page)).toBeTruthy()
  const identity = (await identityOf(page))!

  // Only the identity contract, signed with its `#sak`. The list is subscribed
  // to as before.
  await expect.poll(authorized).toEqual([identity])
  expect(subs.find((sub) => sub.authorization)!.authorization).toMatch(/^shelter /)
  expect(subs.some((sub) => sub.channelID !== identity)).toBe(true)

  // A restored session, on a new socket
  subs.length = 0
  await page.reload()
  await expect(page.locator('.session')).toContainText(username)
  await expect.poll(authorized).toEqual([identity])

  // And a login, where the `#sak` only comes out of the contract as it syncs
  await page.getByRole('button', { name: 'log out' }).click()
  await expect(page.locator('.auth')).toBeVisible()
  subs.length = 0
  await login(page, username)
  await expect(page.locator('.session')).toContainText(username)
  await expect.poll(authorized).toEqual([identity])
})

// What the admin sends from the Users page of chel's dashboard. It goes to
// every account on the server.
async function sendFromDashboard (request: APIRequestContext, text: string): Promise<void> {
  const response = await request.post(`http://127.0.0.1:${DASHBOARD_PORT}/api/messages`, {
    // Any user name works, only the password is checked
    headers: { authorization: `Basic ${btoa(`admin:${DASHBOARD_PASSWORD}`)}` },
    data: { text }
  })
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject({ failed: 0 })
}

test('shows a message sent from the server dashboard', async ({ page, request }) => {
  const unsubs = watchSubs(page, 'unsub')
  const username = await signup(page)
  await expect.poll(() => identityOf(page)).toBeTruthy()
  const identity = (await identityOf(page))!
  const messages = page.locator('.server-message span')

  await sendFromDashboard(request, 'Down for maintenance on Saturday')
  await expect(messages).toHaveText(['Down for maintenance on Saturday'])

  // Sent while logged out, it waits on the server and comes with the next
  // login. So it is sent after the UNSUB, which tells the server this socket
  // is not the account anymore. Before that it would come at once, and the
  // app would drop it.
  await page.getByRole('button', { name: 'log out' }).click()
  await expect(page.locator('.auth')).toBeVisible()
  await expect.poll(() => unsubs.map((unsub) => unsub.channelID)).toContain(identity)
  await sendFromDashboard(request, 'Back up on Sunday')
  await login(page, username)
  await expect(page.locator('.session')).toContainText(username)
  // The first one went at logout, and the server sent it only once
  await expect(messages).toHaveText(['Back up on Sunday'])
})

// The server's own messages on the socket the app already has. Code 1000 comes
// from a check the server runs once an hour, too slow to wait for here.
async function routeSocket (page: Page): Promise<(data: object) => void> {
  let socket: WebSocketRoute | undefined
  await page.routeWebSocket(() => true, (route) => {
    // Everything else still goes to the real server and back
    route.connectToServer()
    socket = route
  })
  return (data) => {
    if (!socket) throw new Error('The app has no socket yet')
    socket.send(JSON.stringify({ type: 'server_message', data }))
  }
}

test('shows what the server sends, until it is dismissed', async ({ page }) => {
  const serverSends = await routeSocket(page)
  const username = await signup(page)
  const messages = page.locator('.server-message span')

  serverSends({ code: 1000 })
  await expect(messages).toHaveText([CREDITS])

  // The server warns again while the credits keep running low, and once is
  // enough. Its admin's text is shown as it is, never as HTML. A code the app
  // does not know yet still shows, and two such codes are two messages even
  // though they show the same words.
  serverSends({ code: 1000 })
  serverSends({ text: 'Down for <b>maintenance</b> on Saturday' })
  serverSends({ code: 1999 })
  serverSends({ code: 2000 })
  const all = [CREDITS, 'Down for <b>maintenance</b> on Saturday', UNKNOWN, UNKNOWN]
  await expect(messages).toHaveText(all)
  await expect(page.locator('.server-message b')).toHaveCount(0)

  // The server sends each one once, so a reload must not lose them
  await page.reload()
  await expect(page.locator('.session')).toContainText(username)
  await expect(messages).toHaveText(all)

  await page.locator('.server-message', { hasText: CREDITS })
    .getByRole('button', { name: 'dismiss' }).click()
  await expect(messages).toHaveText(all.slice(1))

  // The second click of a double-click must not dismiss the message that
  // moved up into its place
  await page.locator('.server-message', { hasText: 'maintenance' })
    .getByRole('button', { name: 'dismiss' }).dblclick()
  await expect(messages).toHaveText([UNKNOWN, UNKNOWN])
  await page.reload()
  await expect(page.locator('.session')).toContainText(username)
  await expect(messages).toHaveText([UNKNOWN, UNKNOWN])

  // They were for this account. Not for whoever logs in next, and neither is
  // one that comes in after logging out.
  await page.getByRole('button', { name: 'log out' }).click()
  await expect(page.locator('.auth')).toBeVisible()
  serverSends({ text: 'Too late' })
  await login(page, username)
  await expect(page.locator('.session')).toContainText(username)
  await expect(page.locator('.list-tabs button')).toHaveText(['My todos'])
  await expect(messages).toHaveCount(0)
})

// Each window saves the whole state, so a message dismissed in one window has
// to go from the others too. Otherwise one that still shows it saves it back,
// and the next window opened shows it again.
test('a message dismissed in one window goes from the others too', async ({ context }) => {
  const one = await context.newPage()
  const sendOne = await routeSocket(one)
  const username = await signup(one)
  const two = await context.newPage()
  const sendTwo = await routeSocket(two)
  await two.goto('/app/')
  await expect(two.locator('.session')).toContainText(username)

  // The server sends it to every window of the account
  sendOne({ code: 1000 })
  sendTwo({ code: 1000 })
  await expect(one.locator('.server-message span')).toHaveText([CREDITS])
  await expect(two.locator('.server-message span')).toHaveText([CREDITS])

  await one.getByRole('button', { name: 'dismiss' }).click()
  await expect(two.locator('.server-message')).toHaveCount(0)

  // Only the second window is left to save
  await one.close()
  await addTodo(two, 'saved from the second window')
  await expect(two.locator('.todo-status')).toBeHidden()
  const three = await context.newPage()
  await three.goto('/app/')
  await expect(titles(three)).toHaveText(['saved from the second window'])
  await expect(three.locator('.server-message')).toHaveCount(0)
})

// Another tab logging out ends the session in this one too. Otherwise its
// socket would still get the old account's own messages, and show them to
// whoever logs in here next.
test('logging out in one tab stops the messages in the others too', async ({ context }) => {
  const one = await context.newPage()
  await signup(one)
  await expect.poll(() => identityOf(one)).toBeTruthy()
  const identity = (await identityOf(one))!
  const two = await context.newPage()
  const unsubs = watchSubs(two, 'unsub')
  await two.goto('/app/')
  await expect(two.locator('.list-tabs button')).toHaveText(['My todos'])

  await one.getByRole('button', { name: 'log out' }).click()
  await expect(two.locator('.auth')).toBeVisible()
  // The server sends the account its messages over that SUB
  await expect.poll(() => unsubs.map((unsub) => unsub.channelID)).toContain(identity)

  // Whoever logs in there next has a session of their own, saved as usual
  const username = await signup(two)
  await two.reload()
  await expect(two.locator('.session')).toContainText(username)
})
