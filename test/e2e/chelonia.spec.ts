// The Chelonia half: an account really exists on the server, the todos really
// go through the KV slot, and two browsers really converge.

import { expect, test } from '@playwright/test'
import { PASSWORD, addTodo, login, loginForm, newUsername, signup, titles } from './helpers.ts'

test('a session survives a reload', async ({ page }) => {
  await signup(page)
  await addTodo(page, 'survive a reload')

  await page.reload()

  await expect(titles(page)).toHaveText(['survive a reload'])
})

// Making a list adds to the account's contract, and in Chelonia's full mode
// that needs a message log the browser does not keep across a reload. So this
// is what breaks if the app stops running as a lightweight client.
test('a list made after a reload is saved', async ({ page }) => {
  await signup(page)
  await page.reload()
  await expect(page.locator('.list-tabs button')).toHaveText(['My todos'])

  await page.getByLabel('New list').fill('made after a reload')
  await page.getByRole('button', { name: 'Add list' }).click()
  await expect(page.locator('.list-tabs button')).toHaveText(['My todos', 'made after a reload'])
  await expect(page.locator('.list-error')).toBeHidden()
})

test('logging out clears the browser, logging back in recovers the todos', async ({ page }) => {
  const username = await signup(page)
  await addTodo(page, 'recovered from the contract')

  await page.getByRole('button', { name: 'log out' }).click()
  await expect(page.locator('.auth')).toBeVisible()

  // Nothing local is reused after this point: the keys are decrypted out of
  // the contract using the key derived from the password.
  const saved = await page.evaluate(() => localStorage.getItem('todomvc/chelonia-state'))
  expect(saved).toBeNull()

  await login(page, username)

  await expect(page.locator('.session')).toContainText(username)
  await expect(titles(page)).toHaveText(['recovered from the contract'])
})

// The other tab keeps the whole session in memory with its saving watcher
// still armed, so without the storage listener its next write would put the
// keys back and a reload would be logged in again.
test('logging out in one tab does not let another tab save the session back',
  async ({ context }) => {
    const one = await context.newPage()
    await signup(one)
    await addTodo(one, 'written before logging out')

    const two = await context.newPage()
    await two.goto('/app/')
    await expect(titles(two)).toHaveText(['written before logging out'])

    await one.getByRole('button', { name: 'log out' }).click()
    await expect(one.locator('.auth')).toBeVisible()

    // The second tab drops the session as soon as it sees the key go.
    await expect(two.locator('.auth')).toBeVisible()

    await two.reload()
    await expect(two.locator('.auth')).toBeVisible()
    const saved = await two.evaluate(() => localStorage.getItem('todomvc/chelonia-state'))
    expect(saved).toBeNull()
  })

// A tab with no session has nothing to end when another tab logs out. It may
// be logging in, and a reset there would abort that login's requests.
test('logging out in one tab does not break a login in another', async ({ context }) => {
  const one = await context.newPage()
  const username = await signup(one)
  const two = await context.newPage()
  await two.goto('/app/')
  await expect(two.locator('.session')).toContainText(username)

  // Logged out in both, then in again only in the first
  await two.getByRole('button', { name: 'log out' }).click()
  await expect(loginForm(one)).toBeVisible()
  await login(one, username)
  await expect(one.locator('.session')).toContainText(username)
  await expect(loginForm(two)).toBeVisible()

  // The second tab's login waits at its first request until the first tab
  // has logged out and the second has seen it
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let lookups = 0
  await two.route('**/name/**', async (route) => {
    lookups++
    await held
    await route.continue().catch(() => {})
  })
  await two.evaluate(() => {
    window.addEventListener('storage', (e) => {
      if (e.key === 'todomvc/chelonia-state' && e.newValue === null) {
        document.body.dataset.sawLogout = 'yes'
      }
    })
  })
  await login(two, username)
  await expect.poll(() => lookups).toBe(1)
  await one.getByRole('button', { name: 'log out' }).click()
  await expect(loginForm(one)).toBeVisible()
  await expect(two.locator('body')).toHaveAttribute('data-saw-logout', 'yes')
  release()

  await expect(two.locator('.session')).toContainText(username)
  await expect(two.locator('.list-tabs button')).toHaveText(['My todos'])
})

test('a wrong password and an unknown user look the same', async ({ page }) => {
  const username = await signup(page)
  await page.getByRole('button', { name: 'log out' }).click()

  await login(page, username, 'not-the-right-password')
  await expect(page.locator('.auth-error')).toHaveText('Incorrect username or password.')

  await page.reload()
  await login(page, newUsername())
  await expect(page.locator('.auth-error')).toHaveText('Incorrect username or password.')
})

// A wrong password comes back as a 500 from the zkpp routes, so the two have to
// be told apart by whether the server answered at all.
test('a login that never reaches the server says so', async ({ page }) => {
  const username = await signup(page)
  await page.getByRole('button', { name: 'log out' }).click()

  await page.route('**/name/**', (route) => route.abort('connectionfailed'))
  await login(page, username)

  await expect(page.locator('.auth-error')).toContainText('Could not reach the server')
})

test('a taken username is reported as taken', async ({ page }) => {
  const username = await signup(page)
  await page.getByRole('button', { name: 'log out' }).click()

  await page.getByRole('button', { name: 'Create an account' }).click()
  await page.getByLabel('Username').fill(username)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()

  await expect(page.locator('.auth-error')).toHaveText('That username is already taken.')
})

// The publish error carries the HTTP status on `cause`, so signup can say why
// the server turned it down. chel answers these with a plain-text body.
for (const [status, message] of [
  [403, 'Signups are disabled on this server.'],
  [409, 'That username is already taken.'],
  [429, 'Too many signups from this network. Try again in a while.']
] as const) {
  test(`a signup refused with ${status} says why`, async ({ page }) => {
    await page.goto('/app/')
    await page.getByRole('button', { name: 'Create an account' }).click()
    await page.route('**/event', (route) => route.request().method() === 'POST'
      ? route.fulfill({ status, contentType: 'text/plain', body: 'refused' })
      : route.continue())
    await page.getByLabel('Username').fill(newUsername())
    await page.getByLabel('Password').fill(PASSWORD)
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.locator('.auth-error')).toHaveText(message)
  })
}

// The rule is isValidUsername from @chelonia/lib, the one chel checks names
// with. Each way a name can break it is caught before anything is sent.
for (const [why, username] of [
  ['an uppercase letter', 'Alice'],
  ['a hyphen at the start', '-alice'],
  ['an underscore at the end', 'alice_'],
  ['the same separator twice', 'al--ice'],
  ['81 characters', 'a'.repeat(81)]
] as const) {
  test(`a username with ${why} is caught before any request`, async ({ page }) => {
    await page.goto('/app/')
    await page.getByRole('button', { name: 'Create an account' }).click()

    let requested = false
    await page.route(/\/(name|zkpp)\//, (route) => { requested = true; route.continue() })

    await page.getByLabel('Username').fill(username)
    await page.getByLabel('Password').fill(PASSWORD)
    await page.getByRole('button', { name: 'Create account' }).click()

    await expect(page.locator('.auth-error')).toContainText('lowercase letters')
    expect(requested).toBe(false)
  })
}

test('a bad username is caught at login too, before any request', async ({ page }) => {
  await page.goto('/app/')

  let requested = false
  await page.route(/\/(name|zkpp)\//, (route) => { requested = true; route.continue() })

  await page.getByLabel('Username').fill('Alice')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Log in' }).click()

  await expect(page.locator('.auth-error')).toContainText('lowercase letters')
  expect(requested).toBe(false)
})

test('the longest username the rule allows can sign up', async ({ page }) => {
  // 80 characters, with both separators in it: the app lets it through and
  // the server takes it, so the two agree at the limit
  const username = `${newUsername()}_`.padEnd(80, 'x')
  expect(username).toHaveLength(80)
  await signup(page, username)
})

test('two browsers on the same account converge', async ({ browser }) => {
  const one = await browser.newContext()
  const two = await browser.newContext()
  const pageOne = await one.newPage()
  const pageTwo = await two.newPage()

  try {
    const username = await signup(pageOne)
    await pageTwo.goto('/app/')
    await login(pageTwo, username)
    await expect(pageTwo.locator('.session')).toContainText(username)

    // A write in one browser reaches the other over pubsub, with nothing in
    // the UI subscribed to anything.
    await addTodo(pageOne, 'from browser one')
    await expect(titles(pageTwo)).toHaveText(['from browser one'])

    // Force the collision instead of hoping the two writes happen to overlap:
    // hold browser one's write back so browser two's lands first. Browser one
    // is then writing against an etag the server has already moved past, which
    // is the 409/412 path.
    let writes = 0
    await pageOne.route('**/kv/**', async (route) => {
      if (route.request().method() === 'POST') {
        writes += 1
        if (writes === 1) await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await route.continue()
    })

    await Promise.all([
      addTodo(pageOne, 'racing one'),
      addTodo(pageTwo, 'racing two')
    ])

    await expect.poll(() => titles(pageOne).allTextContents()).toHaveLength(3)
    await expect.poll(() => titles(pageTwo).allTextContents()).toHaveLength(3)

    const [inOne, inTwo] = await Promise.all([
      titles(pageOne).allTextContents(),
      titles(pageTwo).allTextContents()
    ])
    // Converged: same todos, same order. Which of the two racing writes sorts
    // first is not fixed, since they can land on the same millisecond.
    expect(inOne).toEqual(inTwo)
    expect([...inOne].sort()).toEqual(['from browser one', 'racing one', 'racing two'])

    // More than one POST means the rejected write was re-run against the newer
    // value rather than being dropped or overwriting it.
    expect(writes).toBeGreaterThan(1)

    // And a toggle from the second browser lands in the first.
    await pageTwo.locator('.todo-list li').first().locator('.toggle').click()
    await expect(pageOne.locator('.todo-list li').first()).toHaveClass(/completed/)
  } finally {
    await one.close()
    await two.close()
  }
})
