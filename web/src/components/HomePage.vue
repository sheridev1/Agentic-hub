<template>
  <q-page class="ah-page">
    <div class="ah-page-head">
      <div class="text-h5 text-weight-bold">{{ greeting }}</div>
      <div class="text-body2 text-muted">{{ summary }}</div>
    </div>

    <div class="ah-home">
      <!-- main: your day -->
      <div class="column no-wrap q-gutter-y-lg" style="min-width: 0">
        <today-card />
      </div>

      <!-- side: watchers, shortcuts, a new chat -->
      <div class="column no-wrap q-gutter-y-lg" style="min-width: 0">
        <section v-if="watchKeys.length">
          <div class="ah-section-title">Watchers</div>
          <div class="column no-wrap q-gutter-y-sm">
            <watch-card v-for="k in watchKeys" :key="k" :wkey="k" />
          </div>
        </section>

        <section v-if="state.me?.quickActions.length">
          <div class="ah-section-title">Quick actions</div>
          <div class="ah-tiles">
            <q-btn v-for="qa in state.me.quickActions" :key="qa.label" class="ah-card ah-tile" flat no-caps align="left" :loading="busy === qa.label" :disable="!!busy" @click="quick(qa.label)">
              <div class="row no-wrap items-center q-gutter-x-sm full-width">
                <div class="ah-icon-chip" style="width: 34px; height: 34px; flex: none"><q-icon :name="qa.icon || 'bolt'" size="19px" /></div>
                <div class="col text-body2 text-weight-medium text-left" style="line-height: 1.3">{{ qa.label }}</div>
              </div>
            </q-btn>
          </div>
        </section>

        <section>
          <div class="ah-section-title">New chat</div>
          <q-form class="ah-card q-pa-md column q-gutter-y-sm" @submit="create">
            <q-input v-model="form.text" type="textarea" autogrow borderless placeholder="What should the agent do?" :input-style="{ minHeight: '72px', fontSize: '15px' }" enterkeyhint="send" v-on="enter" />
            <q-separator />
            <div class="row q-col-gutter-sm items-center">
              <q-select v-model="form.repo" :options="state.me?.repos || []" label="Repo" dense borderless options-dense class="col-12 ah-select-pill" />
              <q-select v-model="form.model" :options="state.me?.models || []" label="Model" dense borderless options-dense emit-value map-options class="col-6 ah-select-pill" />
              <q-select v-model="form.permissionMode" :options="state.me?.modes || []" label="Permissions" dense borderless options-dense emit-value map-options class="col-6 ah-select-pill" />
            </div>
            <div class="row items-center no-wrap">
              <q-toggle v-model="form.worktree" dense class="col text-body2" label="Isolated worktree" />
              <q-btn type="submit" color="primary" unelevated rounded no-caps icon-right="send" label="Start" class="q-px-md" :loading="busy === 'new'" :disable="!form.text.trim() || !!busy" />
            </div>
          </q-form>
        </section>
      </div>
    </div>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, reactive, ref } from 'vue'
import { WATCH, api, enterSends, go, state } from '../store.js'
import TodayCard from './TodayCard.vue'
import WatchCard from './WatchCard.vue'

const $q = useQuasar()
const watchKeys = computed(() => Object.keys(WATCH).filter(k => state.watchers[k]))
const busy = ref('')
const d = state.me?.defaults || {}
const form = reactive({ repo: state.me?.repos[0], model: d.model, permissionMode: d.permissionMode, worktree: !!d.worktree, text: '' })

const greeting = computed(() => {
  const h = new Date().getHours()
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
})
const summary = computed(() => {
  const day = state.brain?.enabled && state.brain.day
  const n = (k, word) => k ? `${k} ${word}${k === 1 ? '' : 's'}` : ''
  const parts = [
    n(state.chats.filter(c => c.status === 'running').length, 'agent') && `${n(state.chats.filter(c => c.status === 'running').length, 'agent')} working`,
    n(state.approvals.length, 'approval') && `${n(state.approvals.length, 'approval')} waiting`,
    day && n(day.tasks.filter(t => ['proposed', 'proposed-later'].includes(t.status)).length, 'task') && `${n(day.tasks.filter(t => ['proposed', 'proposed-later'].includes(t.status)).length, 'plan item')} waiting for Approve plan`,
    day && n(day.drafts.filter(x => x.status === 'waiting').length, 'draft') && `${n(day.drafts.filter(x => x.status === 'waiting').length, 'draft')} to review`
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'All quiet.'
})

async function run (key, fn) {
  busy.value = key
  try {
    const chat = await fn()
    go(`#/chat/${chat.id}`)
  } catch (e) {
    $q.notify({ type: 'negative', message: e.message })
  } finally {
    busy.value = ''
  }
}

const create = () => form.text.trim() && run('new', () => api('/api/chats', { method: 'POST', body: { ...form } }))
const quick = label => run(label, () => api('/api/quick-actions', { method: 'POST', body: { label } }))
const enter = enterSends(create)
</script>

<style scoped>
.ah-home { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; align-items: start; }
@media (min-width: 1100px) { .ah-home { grid-template-columns: minmax(0, 1.65fr) minmax(320px, 1fr); } }
.ah-tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ah-tile { padding: 10px 12px; min-height: 58px; }
</style>
