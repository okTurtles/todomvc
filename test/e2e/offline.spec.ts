// Writes made while the server is unreachable: what is shown, what is kept,
// what is sent later and what is thrown away.

import { expect, test } from '@playwright/test'
import { addTodo, items, login, loginForm, signup, titles } from './helpers.ts'
import { PORT } from './ports.ts'

// While the browser is offline, Chelonia only schedules a reconnection to a
// server at localhost or 127.0.0.1, which is what the other tests use. Any
// other name, like the public demo's, has to work without it.
test('going offline shows on a domain that is not localhost too', async ({ page, context }) => {
  await page.goto(`http://todomvc.localhost:${PORT}/app/`)
  await signup(page)
  await addTodo(page, 'written while connected')

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')
  await addTodo(page, 'written while offline')
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  await context.setOffline(false)
  await expect(page.locator('.todo-notice')).toBeHidden()
  await page.reload()
  await expect(titles(page)).toHaveText(['written while connected', 'written while offline'])
})

test('a change made while the server is unreachable is sent once it is back', async ({ page, context }) => {
  await signup(page)
  await addTodo(page, 'written while connected')

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')

  // Still editable. The change shows at once and waits in the queue.
  await addTodo(page, 'written while offline')
  await expect(titles(page)).toHaveText(['written while connected', 'written while offline'])
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  await context.setOffline(false)
  await expect(page.locator('.todo-notice')).toBeHidden()
  await expect(page.locator('.todo-status')).toBeHidden()

  // Nothing is queued any more, so this is what the server has.
  await page.reload()
  await expect(titles(page)).toHaveText(['written while connected', 'written while offline'])
})

test('several queued writes all land, in the order they were made', async ({ page, context }) => {
  await signup(page)
  await addTodo(page, 'landed before going offline')
  // Only on screen once the server has it. The status line counts queued
  // writes, so it is already hidden while this one is still on its way.
  await expect(titles(page)).toHaveText(['landed before going offline'])

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')

  await addTodo(page, 'first')
  await addTodo(page, 'second')
  // A todo the server already has, so this is a change queued behind two
  // others that has to be applied after them.
  await page.locator('.todo-list li').first().locator('.toggle').click()
  await expect(page.locator('.todo-notice')).toContainText('3 waiting')
  await expect(page.locator('.todo-list li').first()).toHaveClass(/completed/)

  await context.setOffline(false)
  await expect(page.locator('.todo-notice')).toBeHidden()
  await expect(page.locator('.todo-status')).toBeHidden()

  await page.reload()
  await expect(titles(page)).toHaveText(['landed before going offline', 'first', 'second'])
  await expect(page.locator('.todo-list li').first()).toHaveClass(/completed/)
})

// A todo made offline is not on the server yet, so a tick sent on its own
// would find no todo to tick, do nothing and be counted as done. The queue
// sends a list's waiting writes together, in order, instead.
test('a todo made offline can be ticked off before it lands', async ({ page, context }) => {
  await signup(page)
  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')

  await addTodo(page, 'made and ticked while offline')
  await page.locator('.todo-list li').first().locator('.toggle').click()
  await expect(page.locator('.todo-notice')).toContainText('2 waiting')
  await expect(page.locator('.todo-list li').first()).toHaveClass(/completed/)

  await context.setOffline(false)
  await expect(page.locator('.todo-notice')).toBeHidden()
  await page.reload()
  await expect(page.locator('.todo-list li').first()).toHaveClass(/completed/)
})

test('a todo made offline can be renamed or deleted before it lands', async ({ page, context }) => {
  await signup(page)
  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')

  await addTodo(page, 'to rename')
  await items(page).first().locator('label').dblclick()
  await page.locator('.edit').fill('renamed while offline')
  await page.locator('.edit').press('Enter')

  await addTodo(page, 'to delete')
  await items(page).last().hover()
  await items(page).last().locator('.destroy').click()

  await expect(titles(page)).toHaveText(['renamed while offline'])
  await expect(page.locator('.todo-notice')).toContainText('4 waiting')

  await context.setOffline(false)
  await expect(page.locator('.todo-notice')).toBeHidden()
  await page.reload()
  await expect(titles(page)).toHaveText(['renamed while offline'])
})

// The socket is still up here, only the todo writes get no answer, so the app
// thinks it is online. A change made then still has to wait behind the queued
// ones, or it would be sent on its own against a value without them.
test('a change made while earlier ones are still waiting goes behind them', async ({ page }) => {
  await signup(page)

  let refuse = true
  await page.route('**/kv/**', (route) => refuse && route.request().method() === 'POST'
    ? route.abort('connectionfailed')
    : route.continue())

  await addTodo(page, 'queued while online')
  await expect(page.locator('.todo-status')).toContainText('Sending 1 change')
  await items(page).first().locator('.toggle').click()
  await expect(page.locator('.todo-status')).toContainText('Sending 2 changes')
  await expect(items(page).first()).toHaveClass(/completed/)

  // Retried on a timer, so this waits longer than the rest.
  refuse = false
  await expect(page.locator('.todo-status')).toBeHidden({ timeout: 45_000 })

  await page.reload()
  await expect(titles(page)).toHaveText(['queued while online'])
  await expect(items(page).first()).toHaveClass(/completed/)
})

// The saved state would otherwise render the last known todos as though they
// were live.
test('a reload with the server unreachable says so instead of showing old todos', async ({ page }) => {
  await signup(page)
  await addTodo(page, 'saved before the reload')

  // Going offline for real would stop the page itself loading, so only the
  // server's own routes are cut off and the app's files are left alone.
  await page.route('**/*', (route) => {
    const { pathname } = new URL(route.request().url())
    return pathname.startsWith('/app/') || pathname.startsWith('/assets/')
      ? route.continue()
      : route.abort('connectionfailed')
  })

  await page.reload()

  await expect(page.locator('.boot-error')).toContainText('Could not reach the server')
  await expect(titles(page)).toHaveText([])
})

test('a queued write survives a reload and is sent when the server is back', async ({ page }) => {
  await signup(page)

  // Only the todo write is cut off, so the page still loads and the session
  // still restores. The request fails without an answer, which is what sends
  // the write to the queue.
  let refuse = true
  await page.route('**/kv/**', (route) => refuse && route.request().method() === 'POST'
    ? route.abort('connectionfailed')
    : route.continue())

  await addTodo(page, 'queued across a reload')
  await expect(page.locator('.todo-status')).toContainText('Sending 1 change')

  // Chelonia's own db is an in-memory map here, so the queue is kept in
  // localStorage or it would not outlive the page.
  const queued = await page.evaluate(() => localStorage.getItem('todomvc/pending-writes'))
  expect(queued).toContain('addTodo')

  await page.reload()
  await expect(titles(page)).toHaveText(['queued across a reload'])
  await expect(page.locator('.todo-status')).toContainText('Sending 1 change')

  // Retried on a timer, so this waits longer than the rest.
  refuse = false
  await expect(page.locator('.todo-status')).toBeHidden({ timeout: 45_000 })

  // Sent, not just shown on top of what the server has.
  await page.reload()
  await expect(titles(page)).toHaveText(['queued across a reload'])
})

// A write the server answers with an error gets the same answer next time, so
// it is dropped rather than retried forever.
test('a queued write the server refuses is dropped and reported', async ({ page, context }) => {
  const username = await signup(page)

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')
  await addTodo(page, 'the server will say no to this')
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  await page.route('**/kv/**', (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 400, contentType: 'text/plain', body: 'no' })
    : route.continue())

  await context.setOffline(false)
  await expect(page.locator('.todo-error')).toContainText('refused by the server')
  // Off the list as well as out of the queue, so nothing is waiting.
  await expect(titles(page)).toHaveText([])
  await expect(page.locator('.todo-status')).toBeHidden()
  await expect(page.locator('.todo-notice')).toBeHidden()
  // The How it works panel must not say it went out
  await expect(page.locator('.explainer-card')).toBeHidden()

  // The notice is about a write that no longer exists, so it must not come
  // back from the saved state on the next visit.
  await page.unroute('**/kv/**')
  await page.reload()
  // Wait for the session to be back before checking the notice is not, or
  // this passes against a page that has not finished starting.
  await expect(page.locator('.session')).toContainText(username)
  await expect(titles(page)).toHaveText([])
  await expect(page.locator('.todo-error')).toBeHidden()
})

// `load` retries every stored write before anything can filter them, so a
// write left behind by whoever used this browser before is attempted under the
// new account and fails. That is not this user's business.
test('a queued write left by another account is dropped without a word', async ({ page, context }) => {
  await signup(page)

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')
  await addTodo(page, 'belongs to the account before this one')
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  // Losing the session without logging out is the only way the queue can
  // outlive the account that filled it.
  await page.evaluate(() => localStorage.removeItem('todomvc/chelonia-state'))
  await context.setOffline(false)
  await page.reload()

  const next = await signup(page)
  await expect(page.locator('.session')).toContainText(next)
  await expect(titles(page)).toHaveText([])
  await expect(page.locator('.todo-error')).toBeHidden()
  await expect(page.locator('.todo-status')).toBeHidden()
})

test('logging out with writes still queued warns, and drops them once confirmed', async ({ page, context }) => {
  const username = await signup(page)
  await addTodo(page, 'written while connected')

  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')
  await addTodo(page, 'never sent')
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  // Dismissed, so the session stays and so does the queued write.
  let asked = ''
  page.once('dialog', (dialog) => { asked = dialog.message(); dialog.dismiss() })
  await page.getByRole('button', { name: 'log out' }).click()
  await expect.poll(() => asked).toContain('1 change made offline will be lost')
  await expect(page.locator('.session')).toContainText(username)
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'log out' }).click()
  await expect(loginForm(page)).toBeVisible()

  // The keys that would have signed it went with the session, so it was never
  // going to be sent.
  await context.setOffline(false)
  await login(page, username)
  await expect(titles(page)).toHaveText(['written while connected'])
})

// Dropping the writes saves the queue without them, and that can fail. The
// logout still has to end the session, and the write must not go out later.
test('logging out ends the session even when the queued writes cannot be saved', async ({ page, context }) => {
  const username = await signup(page)
  await context.setOffline(true)
  await expect(page.locator('.todo-notice')).toContainText('Not connected')
  await addTodo(page, 'never sent')
  await expect(page.locator('.todo-notice')).toContainText('1 waiting')

  // Like a full localStorage, but only for the queue
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'todomvc/pending-writes') throw new DOMException('Full', 'QuotaExceededError')
      setItem.call(this, key, value)
    }
  })
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'log out' }).click()
  await expect(loginForm(page)).toBeVisible()
  const saved = (key: string) => page.evaluate((key) => localStorage.getItem(key), key)
  expect(await saved('todomvc/chelonia-state')).toBeNull()
  expect(await saved('todomvc/pending-writes')).toBeNull()

  // A new write goes behind any still queued, so once it lands, a leftover
  // one would have landed too
  await context.setOffline(false)
  await login(page, username)
  await expect(page.locator('.list-tabs button')).toHaveText(['My todos'])
  await addTodo(page, 'written after logging in again')
  await expect(page.locator('.todo-status')).toBeHidden()
  await page.reload()
  await expect(titles(page)).toHaveText(['written after logging in again'])
})

test('list controls are disabled while the server is unreachable', async ({ page, context }) => {
  await signup(page)

  await context.setOffline(true)
  await expect(page.locator('.list-note')).toContainText('only be made, renamed or shared')
  await expect(page.getByRole('button', { name: 'Add list' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Share' })).toBeDisabled()
  await expect(page.getByLabel('New list')).toBeDisabled()

  // Todos are not, which is the whole point of the queue.
  await addTodo(page, 'still editable')
  await expect(titles(page)).toHaveText(['still editable'])

  await context.setOffline(false)
  await expect(page.locator('.list-note')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Add list' })).toBeEnabled()
})

// Logging out drops the writes that were never sent. One queued in another tab
// is only in that tab's memory, so that tab has to drop it when it sees the
// logout. Otherwise it stays in the browser and goes out at the next login.
test('logging out in one tab warns about the writes queued in another, and drops them', async ({ context }) => {
  const one = await context.newPage()
  await signup(one)
  const two = await context.newPage()
  await two.goto('/app/')
  await expect(two.locator('.list-tabs button')).toHaveText(['My todos'])

  // Only this tab's todo write fails without an answer, so only it queues one
  await two.route('**/kv/**', (route) => route.request().method() === 'POST'
    ? route.abort('connectionfailed')
    : route.continue())
  await addTodo(two, 'queued in the other tab')
  await expect(two.locator('.todo-status')).toContainText('Sending 1 change')
  const queued = async () =>
    await one.evaluate(() => localStorage.getItem('todomvc/pending-writes')) ?? ''
  expect(await queued()).toContain('queued in the other tab')

  // This tab has nothing queued, and still has to say what is about to be lost
  let asked = ''
  one.once('dialog', (dialog) => { asked = dialog.message(); dialog.accept() })
  await one.getByRole('button', { name: 'log out' }).click()
  await expect(two.locator('.auth')).toBeVisible()
  expect(asked).toContain('1 change made offline will be lost')
  await expect.poll(queued).not.toContain('queued in the other tab')
})
