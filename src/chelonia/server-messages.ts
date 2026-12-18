// Messages the server sends the logged-in account itself, like a warning that
// its credits are running out. The server only sends them over a connection
// that proved it belongs to this account, which auth.ts sets up with
// `chelonia/pubsub/setIdentity`.

import sbp from '@sbp/sbp'
import { PUBSUB_SERVER_MESSAGE, SERVER_MESSAGE_CODE } from '@chelonia/lib/pubsub'
import type { ServerMessage } from '@chelonia/lib/pubsub'
import { state } from './state.ts'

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

// Each window keeps its own copy of the state and saves all of it, so one
// dismissed here would come back with the next save of a window that still
// shows it. The windows tell each other instead.
const dismissed = new BroadcastChannel('todomvc/dismissed-server-messages')

function drop (key: string): void {
  const shown = serverMessages()
  const kept = shown.filter((message) => serverMessageKey(message) !== key)
  if (kept.length !== shown.length) state.serverMessages = kept
}

export function watchServerMessages (): void {
  dismissed.onmessage = ({ data }) => {
    if (typeof data === 'string') drop(data)
  }
  sbp('okTurtles.events/on', PUBSUB_SERVER_MESSAGE, (_client: unknown, message: ServerMessage) => {
    // One that comes in while logging out is not for whoever logs in next
    if (!state.loggedIn) return
    // The credit warning comes again as the credits keep running low. Once on
    // screen is enough.
    const key = serverMessageKey(message)
    if (serverMessages().some((shown) => serverMessageKey(shown) === key)) return
    state.serverMessages = [...serverMessages(), message]
  })
}

export function dismissServerMessage (message: ServerMessage): void {
  const key = serverMessageKey(message)
  drop(key)
  dismissed.postMessage(key)
}
