<template>
  <div v-if="watcher" class="row justify-center">
    <div class="ah-watch">
      <div class="ah-watch-head">
        <q-icon :name="watcher.icon" color="warning" size="18px" />
        <span class="col">{{ watcher.title }}</span>
        <span v-if="item.ts" class="text-caption text-muted text-weight-regular">{{ time(item.ts) }}</span>
      </div>
      <div class="ah-watch-body">
        <div class="ah-md" :class="{ 'ah-fade': long && !expanded }" :style="long && !expanded ? 'max-height: 280px; overflow: hidden' : ''" v-html="watcher.html" />
        <q-btn v-if="long" flat dense size="sm" no-caps color="primary" class="q-mt-xs q-mb-xs" :icon-right="expanded ? 'expand_less' : 'expand_more'" :label="expanded ? 'Show less' : 'Show everything'" @click="expanded = !expanded" />
      </div>
    </div>
  </div>

  <!-- written by Agent Hub, not the user: one quiet line, the text on demand -->
  <details v-else-if="item.kind === 'user' && item.auto" class="ah-auto">
    <summary><q-icon name="smart_toy" size="16px" /><span>{{ item.auto }}</span><span v-if="item.ts">· {{ time(item.ts) }}</span><q-icon name="expand_more" size="18px" class="ah-auto-more" /></summary>
    <div class="ah-auto-text">{{ item.text }}</div>
  </details>

  <div v-else-if="item.kind === 'stopped'" class="row justify-center"><div class="ah-system">Stopped here</div></div>

  <div v-else-if="item.kind === 'user'" class="row justify-end">
    <div class="ah-bubble ah-bubble-me">
      <div style="white-space: pre-wrap"><q-icon v-if="item.images" name="image" class="q-mr-xs" />{{ shownText }}</div>
      <div v-for="f in item.files || []" :key="f" class="row items-center no-wrap q-mt-xs text-caption" style="opacity: .85"><q-icon name="attach_file" class="q-mr-xs" /><span class="ellipsis">{{ f }}</span></div>
      <q-btn v-if="long" flat dense size="sm" no-caps class="q-mt-xs" :label="expanded ? 'Show less' : 'Show more'" @click="expanded = !expanded" />
      <div v-if="item.ts" class="ah-time text-right">{{ time(item.ts) }}</div>
    </div>
  </div>

  <div v-else-if="item.kind === 'text' || item.kind === 'typing'" class="row no-wrap items-start q-gutter-x-sm">
    <img src="/icon.svg" alt="" width="28" height="28" style="flex: none">
    <div class="ah-bubble ah-bubble-agent">
      <div v-if="item.kind === 'typing' && !item.text" class="ah-dots" aria-label="Agent is typing"><span /><span /><span /></div>
      <div v-else class="ah-md" v-html="html" />
      <div v-if="item.ts" class="ah-time">{{ time(item.ts) }}</div>
    </div>
  </div>

  <div v-else-if="item.kind === 'steps'" class="ah-indent">
    <q-expansion-item dense dense-toggle class="ah-steps" header-class="q-px-sm q-py-none">
      <template #header>
        <q-item-section avatar style="min-width: 22px">
          <q-icon :name="running ? 'more_horiz' : failed ? 'error_outline' : 'build'" :color="failed ? 'negative' : 'grey'" size="xs" />
        </q-item-section>
        <q-item-section>
          <q-item-label caption lines="1">
            {{ running ? `Working: ${lastTool.summary}` : `${tools.length} step${tools.length === 1 ? '' : 's'} taken${failed ? ', some with errors' : ''}` }}
          </q-item-label>
        </q-item-section>
      </template>
      <div class="column q-gutter-y-xs q-pa-xs">
        <template v-for="s in item.items" :key="s.id">
          <q-expansion-item v-if="s.kind === 'tool'" dense dense-toggle class="ah-surface rounded-borders" header-class="q-px-sm" :class="{ 'ah-sub': s.sub }">
            <template #header>
              <q-item-section avatar style="min-width: 22px">
                <q-icon :name="s.result === undefined ? 'hourglass_empty' : s.isError ? 'error_outline' : 'check'" :color="s.isError ? 'negative' : s.result === undefined ? 'grey' : 'positive'" size="xs" />
              </q-item-section>
              <q-item-section>
                <q-item-label class="text-weight-medium text-caption">{{ prettyTool(s.name) }}</q-item-label>
                <q-item-label caption lines="1" class="ah-mono">{{ s.summary }}</q-item-label>
              </q-item-section>
            </template>
            <div class="q-pa-sm column q-gutter-xs">
              <pre class="ah-pre">{{ inputText(s.input) }}</pre>
              <pre v-if="s.result !== undefined" class="ah-pre" :class="{ 'text-negative': s.isError }">{{ s.result || '(no output)' }}</pre>
            </div>
          </q-expansion-item>
          <div v-else class="ah-sub text-caption" style="white-space: pre-wrap">{{ s.text }}</div>
        </template>
      </div>
    </q-expansion-item>
  </div>

  <div v-else-if="item.kind === 'result'" class="row justify-center">
    <div class="ah-system" :class="item.ok ? '' : 'text-negative'">
      <q-icon :name="item.ok ? 'task_alt' : 'report'" :color="item.ok ? 'positive' : 'negative'" class="q-mr-xs" />
      {{ item.ok ? 'Finished' : 'Stopped' }}<template v-if="item.ms"> · {{ Math.round(item.ms / 1000) }}s</template><template v-if="item.cost"> · ${{ item.cost.toFixed(2) }} session</template>
      <div v-if="!item.ok && item.text" style="white-space: pre-wrap">{{ item.text }}</div>
    </div>
  </div>

  <div v-else-if="item.kind === 'error'" class="row justify-center">
    <div class="ah-system bg-negative text-white">{{ item.text }}</div>
  </div>
</template>

<script setup>
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { computed, ref } from 'vue'
import { WATCH, prettyTool } from '../store.js'

const props = defineProps({ item: { type: Object, required: true }, active: Boolean })
const expanded = ref(false)

// Posted by a server watcher (its MARK), not typed by the user: "🔔 PR watcher · <headline>\n\n<markdown>"
const watcher = computed(() => {
  const t = props.item.kind === 'user' ? props.item.text || '' : ''
  const w = t && Object.values(WATCH).find(x => t.startsWith(x.mark))
  if (!w) return null
  const [head, ...rest] = t.split('\n')
  const title = head.slice(w.mark.length).replace(/^\s*·?\s*/, '')
  return { icon: w.headIcon, title: title.charAt(0).toUpperCase() + title.slice(1), html: DOMPurify.sanitize(marked.parse(rest.join('\n').trim(), { breaks: true })) }
})
const long = computed(() => (props.item.text || '').length > 600)
const shownText = computed(() => long.value && !expanded.value ? props.item.text.slice(0, 600) + '…' : props.item.text)
const html = computed(() => DOMPurify.sanitize(marked.parse(props.item.text || '', { breaks: true })))

const tools = computed(() => (props.item.items || []).filter(i => i.kind === 'tool'))
const lastTool = computed(() => tools.value.at(-1) || {})
const running = computed(() => props.active && tools.value.some(t => t.result === undefined))
const failed = computed(() => tools.value.some(t => t.isError))

const inputText = i => typeof i?.command === 'string' ? `$ ${i.command}` : JSON.stringify(i || {}, null, 2)
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
</script>

<style scoped>
.ah-auto { font-size: 13px; color: var(--ah-muted); }
.ah-auto summary { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; cursor: pointer; list-style: none; }
.ah-auto summary::-webkit-details-marker { display: none; }
.ah-auto summary:hover { color: var(--ah-ink); }
.ah-auto summary:focus-visible { outline: 2px solid var(--ah-link); outline-offset: 2px; border-radius: 8px; }
.ah-auto[open] .ah-auto-more { transform: rotate(180deg); }
.ah-auto-text { margin-top: 4px; padding: 12px 16px; max-height: 50vh; overflow: auto; border-radius: var(--ah-radius); background: var(--ah-surface); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
