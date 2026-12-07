<template>
  <span v-if="facts.length" class="ah-facts">
    <a v-for="f in facts" :key="f.id" :href="f.url || undefined" target="_blank" rel="noopener" class="ah-fact" :class="`is-${f.status}`" :aria-label="label(f)">
      <q-icon :name="f.status === 'verified' ? 'verified' : f.status === 'stale' ? 'update' : 'help_outline'" size="13px" />
      <q-tooltip max-width="320px">{{ label(f) }}</q-tooltip>
    </a>
  </span>
</template>

<script setup>
import { computed } from 'vue'
import { state } from '../store.js'

const props = defineProps({ ids: { type: Array, default: () => [] } })
const facts = computed(() => (props.ids || []).map(id => state.brain?.day?.facts.find(f => f.id === id)).filter(Boolean).slice(0, 3))
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const label = f => `${f.status === 'verified' ? `Verified ${time(f.checkedAt)}` : f.status === 'stale' ? 'Changed since' : 'Could not verify'}: ${f.title}${f.note && f.note !== 'read from the source' ? ` (${f.note})` : ''}${f.url ? '. Opens the source.' : ''}`
</script>

<style scoped>
.ah-facts { display: inline-flex; gap: 2px; vertical-align: -2px; }
.ah-fact { display: inline-flex; color: var(--q-positive); text-decoration: none; opacity: 0.85; }
.ah-fact:hover { opacity: 1; }
.ah-fact:not([href]) { cursor: default; }
.ah-fact.is-stale, .ah-fact.is-unverified { color: var(--q-warning); }
.ah-fact.is-wrong { color: var(--q-negative); }
</style>
