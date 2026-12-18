<script setup lang="ts">
import type { ServerMessage } from '@chelonia/lib/pubsub'
import {
  dismissServerMessage, serverMessageKey, serverMessages, serverMessageText
} from '../chelonia/server-messages.ts'

// The next message moves up into this one's place, so the second click of a
// double-click would dismiss that one too
function dismiss (event: MouseEvent, message: ServerMessage): void {
  if (event.detail > 1) return
  dismissServerMessage(message)
}
</script>

<template>
  <!-- Always there, so a screen reader reads out a new one when it comes -->
  <div class="server-messages" aria-live="polite">
    <p v-for="message in serverMessages()" :key="serverMessageKey(message)" class="server-message">
      <span>{{ serverMessageText(message) }}</span>
      <button type="button" class="link" @click="dismiss($event, message)">dismiss</button>
    </p>
  </div>
</template>
