<template>
  <q-page class="ah-page" style="max-width: 960px">
    <q-skeleton v-if="!rows" type="rect" height="200px" animation="wave" />
    <q-list v-else separator class="ah-card" style="overflow: hidden">
      <q-item v-for="(r, i) in rows" :key="i" dense>
        <q-item-section>
          <q-item-label class="row items-center q-gutter-x-sm">
            <span class="text-weight-medium">{{ prettyTool(r.tool) }}</span>
            <q-badge v-if="r.decision" :color="color[r.decision] || 'grey'">{{ r.decision }}</q-badge>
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
const color = { blocked: 'negative', deny: 'negative', 'ask-rule': 'orange', allow: 'positive', always: 'positive' }
api('/api/audit').then(r => { rows.value = r }, e => { rows.value = []; $q.notify({ type: 'negative', message: e.message }) })
</script>
