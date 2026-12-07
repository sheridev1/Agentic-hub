<template>
  <q-dialog :model-value="modelValue" :maximized="$q.screen.lt.md" @update:model-value="v => emit('update:modelValue', v)" @show="load">
    <q-card class="column no-wrap" :style="$q.screen.lt.md ? '' : 'width: 900px; max-width: 95vw; height: 85vh'">
      <q-card-section class="row items-center q-py-sm">
        <div class="col">
          <div class="text-subtitle1">Changes</div>
          <div v-if="d" class="text-caption text-grey">{{ d.branch }} vs {{ d.base }}</div>
        </div>
        <q-btn flat round dense icon="refresh" aria-label="Reload" @click="load" />
        <q-btn v-close-popup flat round dense icon="close" aria-label="Close" />
      </q-card-section>
      <q-separator />
      <div class="col scroll q-pa-sm">
        <q-skeleton v-if="!d && !error" type="rect" class="fit" animation="wave" />
        <div v-else-if="error" class="text-negative">{{ error }}</div>
        <template v-else>
          <div class="text-caption text-weight-medium q-mb-xs">Commits ahead of {{ d.base }}</div>
          <pre class="ah-pre q-mb-sm">{{ d.commits || 'None' }}</pre>
          <div class="text-caption text-weight-medium q-mb-xs">Working tree</div>
          <pre class="ah-pre q-mb-sm">{{ d.status || 'Clean' }}</pre>
          <div v-if="d.patch" class="ah-pre" style="max-height: none; padding: 0">
            <div v-for="(l, i) in lines" :key="i" :class="cls(l)" class="q-px-sm">{{ l || ' ' }}</div>
            <div v-if="more" class="q-pa-sm"><q-btn flat dense no-caps label="Show more" @click="limit += 4000" /></div>
          </div>
        </template>
      </div>
    </q-card>
  </q-dialog>
</template>

<script setup>
import { computed, ref } from 'vue'
import { api } from '../store.js'

const props = defineProps({ modelValue: Boolean, chatId: { type: String, required: true } })
const emit = defineEmits(['update:modelValue'])
const d = ref(null)
const error = ref('')
const limit = ref(4000)

const all = computed(() => d.value?.patch.split('\n') || [])
const lines = computed(() => all.value.slice(0, limit.value))
const more = computed(() => all.value.length > limit.value)
const cls = l => l.startsWith('diff --git') ? 'text-weight-bold q-mt-sm'
  : l.startsWith('@@') ? 'ah-hunk'
    : l.startsWith('+') && !l.startsWith('+++') ? 'ah-add'
      : l.startsWith('-') && !l.startsWith('---') ? 'ah-del' : ''

async function load () {
  d.value = null
  error.value = ''
  limit.value = 4000
  try {
    d.value = await api(`/api/chats/${props.chatId}/diff`)
  } catch (e) {
    error.value = e.message
  }
}
</script>

<style scoped>
.ah-add { background: var(--ah-add); }
.ah-del { background: var(--ah-del); }
.ah-hunk { background: var(--ah-hunk); }
</style>
