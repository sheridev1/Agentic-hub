<template>
  <q-page class="ah-page">
    <div class="ah-page-head"><div>
      <h1>{{ greeting }}</h1>
      <p>{{ summary }}</p></div>
    </div>

    <!-- one box to ask or assign anything; the technical choices are folded away with sensible defaults -->
    <q-form class="ah-card ah-ask q-mb-md" @submit="create">
      <q-input id="ah-ask" aria-label="Ask a question or describe a task" v-model="form.text" type="textarea" autogrow borderless placeholder="Ask a question or describe a task in your own words" :input-style="{ minHeight: '28px', fontSize: '17px' }" enterkeyhint="send" v-on="enter" />
      <div v-if="options" class="row q-col-gutter-sm q-mb-md">
        <q-select v-model="form.repo" :options="state.me?.repos || []" label="Project" dense outlined options-dense class="col-12 col-sm-4" />
        <q-select v-model="form.model" :options="state.me?.models || []" label="AI model" dense outlined options-dense emit-value map-options class="col-6 col-sm-4" />
        <q-select v-model="form.permissionMode" :options="state.me?.modes || []" label="Permissions" dense outlined options-dense emit-value map-options class="col-6 col-sm-4" />
        <div class="col-12"><q-toggle v-model="form.worktree" dense label="Work in a separate copy of the code" /></div>
      </div>
      <div class="row items-center q-gutter-sm">
        <q-btn flat dense no-caps class="ah-ghost" icon="tune" :label="options ? 'Hide options' : 'Options'" :aria-expanded="options" @click="options = !options" />
        <q-space />
        <q-btn type="submit" color="primary" unelevated no-caps label="Start" icon-right="arrow_upward" class="q-px-md" :loading="busy === 'new'" :disable="!form.text.trim() || !!busy" />
      </div>
    </q-form>
    <div v-if="state.me?.quickActions.length" class="row items-center q-gutter-sm q-mb-xl ah-quick">
      <q-btn v-for="qa in state.me.quickActions" :key="qa.label" flat dense no-caps class="ah-btn-quiet" :label="qa.label" :loading="busy === qa.label" :disable="!!busy" @click="quick(qa.label)" />
    </div>

    <div class="ah-card ah-stats q-mb-xl">
      <a v-for="x in stats" :key="x.label" class="ah-stat" :class="{ 'is-act': x.act && x.n }" :href="x.hash"><b>{{ x.n }}</b><span>{{ x.label }}</span></a>
    </div>

    <div class="ah-home">
      <div class="column no-wrap q-gutter-y-lg" style="min-width: 0">
        <section>
          <div class="row items-baseline no-wrap">
            <h2 class="ah-section-title col">People waiting for a reply</h2>
            <a href="#/needs" class="text-body2">Open inbox</a>
          </div>
          <div v-if="replies.length" class="ah-card ah-list">
            <a v-for="t in people.slice(0, 5)" :key="t.id" class="ah-row ah-person" :href="`#/needs/${t.id}`">
              <span class="ah-avatar" :style="tint(t.ask.from)" aria-hidden="true">{{ initials(t.ask.from) }}</span>
              <span class="ah-person-text"><b>{{ t.ask.from }}</b><span>{{ plain(t.ask.text) }}</span></span>
              <span class="ah-ref">{{ ago(Date.parse(t.ask.lastAt || t.ask.at) || t.createdAt, true) }}</span>
              <q-icon name="chevron_right" size="20px" class="text-muted" />
            </a>
          </div>
          <div v-else class="ah-card q-pa-md text-body2 text-muted">You're up to date. When someone messages you, a drafted reply appears here for you to check and send.</div>
        </section>
      </div>
      <div class="column no-wrap q-gutter-y-lg" style="min-width: 0">
        <section>
          <h2 class="ah-section-title">Today's plan</h2>
          <today-card />
        </section>
        <section v-if="watchKeys.length">
          <h2 class="ah-section-title">Alerts</h2>
          <div class="ah-card ah-watches"><watch-card v-for="k in watchKeys" :key="k" :wkey="k" /></div>
        </section>
      </div>
    </div>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, reactive, ref } from 'vue'
import { WATCH, ago, api, enterSends, go, needsYouCount, plain, repliesToSend, state, tint } from '../store.js'
import TodayCard from './TodayCard.vue'
import WatchCard from './WatchCard.vue'

const $q = useQuasar()
const watchKeys = computed(() => Object.keys(WATCH).filter(k => state.watchers[k]))
const busy = ref('')
const d = state.me?.defaults || {}
const form = reactive({ repo: state.me?.repos[0], model: d.model, permissionMode: d.permissionMode, worktree: !!d.worktree, text: '' })

const greeting = computed(() => {
  const h = new Date().getHours()
  return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
})
const tasks = computed(() => state.tasks?.tasks || [])
const replies = computed(repliesToSend)
// one line per person; the Inbox has all their messages
const people = computed(() => replies.value.filter((t, i, all) => all.findIndex(x => x.ask.from === t.ask.from && x.ask.space === t.ask.space) === i))
const options = ref(false)
const initials = n => n.split(/\s+/).map(x => x[0]).slice(0, 2).join('').toUpperCase()
const review = computed(() => tasks.value.filter(t => t.kind !== 'ask' && ['ready', 'question', 'blocked', 'failed'].includes(t.status) && !t.working).length)
const active = computed(() => tasks.value.filter(t => t.status === 'running' || (t.working && t.status !== 'queued')).length)
const stats = computed(() => [
  { n: replies.value.length, label: 'Replies to send', hash: '#/needs', act: true },
  { n: review.value, label: 'Work to review', hash: '#/tasks', act: true },
  { n: active.value, label: 'In progress', hash: '#/tasks/active' },
  { n: tasks.value.filter(t => t.status === 'queued').length, label: 'Waiting to start', hash: '#/tasks/queued' }
])
const summary = computed(() => {
  const n = needsYouCount() + review.value + state.approvals.length
  return n ? `${n} item${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} your attention.` : 'Nothing needs your attention right now.'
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
.ah-ask { padding: 12px 14px 14px 20px; border-radius: 18px; box-shadow: var(--ah-float); }
.ah-ask:focus-within { box-shadow: 0 0 0 1.5px var(--ah-link), 0 16px 40px -16px rgba(19, 32, 54, 0.2); }
.ah-ask .q-btn { border-radius: 12px; }
.ah-quick .q-btn { padding: 4px 14px; border-radius: 999px; font-weight: 500; font-size: 13px; }
.ah-person { display: flex; align-items: center; gap: 12px; color: inherit; }
.ah-person:hover { text-decoration: none; }
.ah-person .ah-avatar { flex: none; font-size: 13px; }
.ah-person-text { flex: 1; min-width: 0; font-size: 14px; }
.ah-person-text b { display: block; font-weight: 600; }
.ah-person-text span { display: block; color: var(--ah-muted); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ah-watches { overflow: hidden; }
.ah-watches :deep(> .ah-card) { border-radius: 0; background: none; box-shadow: none; }
.ah-watches :deep(> .ah-card + .ah-card) { border-top: 1px solid var(--ah-border); }
.ah-home { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; align-items: start; }
@media (min-width: 1100px) { .ah-home { grid-template-columns: minmax(0, 1.65fr) minmax(320px, 1fr); } }
h2 { line-height: 1.4; }
</style>
