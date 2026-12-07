<template>
  <q-page class="flex flex-center q-pa-md">
    <q-form class="ah-card column q-gutter-y-md q-pa-lg" style="width: 100%; max-width: 360px" @submit="login">
      <div class="column items-center q-mb-sm">
        <img src="/icon.svg" alt="" width="56" height="56" style="border-radius: 16px" class="q-mb-md">
        <div class="text-h6 text-weight-bold">Agent Hub</div>
        <div class="text-caption text-muted">Your Claude Code agents, on your phone</div>
      </div>
      <q-input v-model="password" type="password" label="Password" outlined rounded autofocus autocomplete="current-password" :error="!!error" :error-message="error">
        <template #prepend><q-icon name="lock_outline" /></template>
      </q-input>
      <q-btn type="submit" color="primary" unelevated rounded no-caps size="md" label="Sign in" :loading="busy" />
    </q-form>
  </q-page>
</template>

<script setup>
import { ref } from 'vue'
import { api, connect, refresh } from '../store.js'

const password = ref('')
const error = ref('')
const busy = ref(false)

async function login () {
  busy.value = true
  error.value = ''
  try {
    await api('/api/login', { method: 'POST', body: { password: password.value } })
    await refresh()
    connect()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
</script>
