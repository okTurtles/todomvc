<script setup lang="ts">
import { computed } from 'vue'
import {
  dismissServerMessage, serverMessages, serverMessageText
} from '../chelonia/server-messages.ts'

const texts = computed(() => serverMessages().map(serverMessageText))
</script>

<template>
  <!-- Always there, so a screen reader reads out a new one when it comes -->
  <div class="server-messages" aria-live="polite">
    <p v-for="(text, index) in texts" :key="index" class="server-message">
      <span>{{ text }}</span>
      <button type="button" class="link" @click="dismissServerMessage(index)">dismiss</button>
    </p>
  </div>
</template>
