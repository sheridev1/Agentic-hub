<template>
  <q-page class="ah-page" style="max-width: 960px">
    <div class="ah-page-head"><div><h1>Activity log</h1><p>Every step the assistant took, newest first.</p></div></div>
    <q-skeleton v-if="!rows" type="rect" height="200px" animation="wave" />
    <q-list v-else separator class="ah-card" style="overflow: hidden">
      <q-item v-for="(r, i) in rows" :key="i" dense>
        <q-item-section>
          <q-item-label class="row items-center q-gutter-x-sm">
            <span class="text-weight-medium">{{ prettyTool(r.tool) }}</span>
            <span v-if="r.decision" class="ah-pill is-small" :class="tone[r.decision]">{{ word[r.decision] || r.decision }}</span>
          </q-item-label>
          <q-item-label caption lines="2" style="font-family: ui-monospace, Menlo, Consolas, monospace; word-break: break-all">{{ r.input }}</q-item-label>
          <q-item-label caption>
            {{ new Date(r.ts).toLocaleString() }} ·
            <a v-if="chatById(r.chatId)" :href="`#/chat/${r.chatId}`">{{ chatById(r.chatId).title || 'chat' }}</a>
            <span v-else>deleted chat</span>
          </q-item-label>
        </q-item-section>
      </q-item>
      <q-item v-if="!rows.length"><q-item-section class="text-grey">No tool calls yet.</q-item-section></q-item>
    </q-list>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { ref } from 'vue'
import { api, chatById, prettyTool } from '../store.js'

const $q = useQuasar()
const rows = ref(null)
const tone = { blocked: 'is-error', deny: 'is-error', 'ask-rule': 'is-warn', allow: 'is-live', always: 'is-live' }
const word = { blocked: 'Blocked', deny: 'Denied', 'ask-rule': 'Needed your OK', allow: 'Allowed', always: 'Always allowed', read: 'Read only', auto: 'Automatic', 'user-send': 'Sent by you' }
api('/api/audit').then(r => { rows.value = r }, e => { rows.value = []; $q.notify({ type: 'negative', message: e.message }) })
</script>
