import { reactive, ref } from 'vue'

const parseRoute = () => {
  const [, name, id] = location.hash.split('/')
  return { name: name || 'home', id }
}

export const state = reactive({
  authed: null,
  me: null,
  chats: [],
  items: {},
  streaming: {},
  approvals: [],
  usage: { today: 0 },
  watchers: {},
  brain: null,
  tasks: null,
  connected: false,
  route: parseRoute()
})

window.addEventListener('hashchange', () => { state.route = parseRoute() })
export const go = hash => { location.hash = hash }

export async function api (url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'x-agent-hub': '1' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && url !== '/api/login') state.authed = false
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status })
  return data
}

export function enterSends (fn) {
  let shift = false
  return {
    keydown: e => {
      shift = e.shiftKey
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); fn() }
    },
    beforeinput: e => {
      if (e.inputType === 'insertLineBreak' && !shift) { e.preventDefault(); setTimeout(fn) }
    }
  }
}

// how the app looks: 'auto' follows the computer, else true (dark) or false (light); kept in this browser
export const look = () => ({ dark: true, light: false })[localStorage.getItem('ah-look')] ?? 'auto'
export const setLook = ($q, v) => { localStorage.setItem('ah-look', v); $q.dark.set(look()) }

// replies on their way out or being closed: hidden from the lists for the few seconds in which Undo is offered
export const held = reactive({})
// a reply the user has edited, by task: moving to another message and back keeps the words
export const replyText = reactive({})
window.addEventListener('beforeunload', e => { if (Object.values(held).includes('waiting')) e.preventDefault() })

export const chatById = id => state.chats.find(c => c.id === id)

export const now = ref(Date.now())
setInterval(() => { now.value = Date.now() }, 30e3)
// a steady colour per person, so a list can be scanned by face
export const tint = name => ({ '--h': [215, 262, 172, 28, 338, 142, 48][[...String(name || '')].reduce((n, c) => (n * 33 + c.charCodeAt(0)) >>> 0, 5381) % 7] })
export function ago (ts, short = false) {
  const m = Math.floor((now.value - ts) / 60e3)
  if (m < 1) return 'just now'
  if (m < 60) return short ? `${m}m` : `${m} min ago`
  if (m < 1440) return short ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 60)} h ago`
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

// "tenant=fams fix: fm-8270 #time 1h 30m event start…" → { key: 'FM-8270', text: 'event start…' }
export function prTitle (title = '') {
  const m = title.match(/^(?:tenant=\S+\s+)?\w+:\s*(fm-\d+)\s*(?:#time\s+(?:\d+(?:\.\d+)?[hm]\s*)+)?(.*)$/i)
  return m ? { key: m[1].toUpperCase(), text: m[2].trim() || title } : { key: '', text: title }
}
// How a task, ticket or chat title reads on screen: its ticket key apart, the team's "V5 || Area ||" marks as dots, no
// markdown. The full title stays in the tooltip.
export const plain = (s = '') => String(s).replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^#+\s*/, '').trim()
export function niceTitle (title = '') {
  const pr = prTitle(title)
  let key = pr.key
  let text = pr.text
  const m = !key && text.match(/^(?:#\d+\s+)?([A-Z][A-Z0-9]+-\d+)[\s:·—-]*(.+)$/)
  if (m) { key = m[1]; text = m[2] }
  text = plain(text).replace(/\s*\|\|\s*/g, ' · ').replace(/^[A-Z0-9]{1,4}( [A-Z]{1,3})? · (?=.)/, '')
  return { key, text }
}
export const taskTitle = t => { const n = niceTitle(t.ticketInfo?.summary && t.ticket ? `${t.ticket} ${t.ticketInfo.summary}` : t.title); return { key: n.key || (t.pr ? `PR #${t.pr}` : ''), text: n.text } }
// Background watchers (server/watcher.js). mark: how the server starts the messages it posts into the chat.
export const WATCH = {
  prwatch: {
    label: 'Pull request alerts', icon: 'rate_review', mark: '🔔 PR watcher', headIcon: 'notifications_active',
    blurb: 'Tells you when someone comments on, approves or merges one of your pull requests.',
    empty: ['Watching your pull requests', 'New comments, reviews and merges will show up here.'], placeholder: 'Ask about a comment…'
  },
  pipewatch: {
    label: 'Build alerts', icon: 'published_with_changes', mark: '🚦 Pipeline watcher', headIcon: 'traffic',
    blurb: 'Restarts paused builds and tells you when one fails, or when a preview link goes live or expires.',
    empty: ['Watching your pipelines', 'Halted pipelines get resumed; failures and preview links show up here.'], placeholder: 'Ask about a pipeline…'
  },
  brain: {
    label: 'Daily planner', icon: 'event_note', mark: '🧠 Brain inbox', headIcon: 'psychology',
    empty: ['Your day starts here', 'Your plan for the day and every update show up here.'], placeholder: 'Message the planner…'
  }
}

// The one-brain helpers: these run as chats too, listed on the Team page instead of the chat list.
export const ROLES = { brain: 'Brain', 'brain-reader': 'Reader', 'brain-verifier': 'Verifier', 'brain-builder': 'Builder', 'brain-checker': 'Checker', 'brain-qa': 'QA', 'brain-learner': 'Learner', 'brain-reviewer': 'Reviewer', poster: 'Poster' }

// Asks for a short optional reason (it teaches the Brain), then runs fn(reason).
export function askReason ($q, { title, message, ok, color = 'primary' }, fn) {
  $q.dialog({
    title,
    message,
    prompt: { model: '', type: 'text', placeholder: 'Why? Optional, it helps future suggestions', outlined: true, dense: true },
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, color, label: ok }
  }).onOk(reason => fn(String(reason || '').trim()))
}
export const STAGES = {
  gathering: { label: 'Gathering', cls: 'is-info' },
  verifying: { label: 'Verifying', cls: 'is-info' },
  planning: { label: 'Planning', cls: 'is-info' },
  ready: { label: 'Ready', cls: 'is-live' },
  running: { label: 'Working', cls: 'is-live' },
  wrapping: { label: 'Wrapping up', cls: 'is-info' },
  wrapped: { label: 'Wrapped up', cls: '' },
  failed: { label: 'Failed', cls: 'is-error' }
}
// Drafted replies to people who wrote in Google Chat or Jira, newest first. Older ones stay on the Work page: a late
// reply is rarely still right, so they are not offered for a quick Send.
const REPLY_DAYS = 3
export const repliesToSend = () => (state.tasks?.tasks || [])
  .filter(t => !held[t.id] && t.kind === 'ask' && t.status === 'ready' && !t.working && t.result?.reply && !t.ask.triage && !t.ask.replySentAt && (t.ask.space || t.ask.jira) &&
    now.value - (Date.parse(t.ask.lastAt || t.ask.at) || t.createdAt) < REPLY_DAYS * 864e5)
  .sort((a, b) => (Date.parse(b.ask.lastAt || b.ask.at) || b.createdAt) - (Date.parse(a.ask.lastAt || a.ask.at) || a.createdAt))
export const needsYouCount = () => {
  const d = state.brain?.day
  if (!d) return repliesToSend().length
  return repliesToSend().length + d.drafts.filter(x => x.status === 'waiting').length +
    d.tasks.filter(t => ['proposed', 'proposed-later', 'question', 'blocked'].includes(t.status)).length +
    (d.plan?.standup && !d.standupPostedAt ? 1 : 0) +
    (state.brain?.ppl?.ok === false ? 1 : 0) +
    ((d.cleanup || []).length ? 1 : 0)
}
// The task flow (server/tasks.js): one chat per task; the user decides in that chat.
export const taskOfChat = chatId => state.tasks?.tasks.find(t => t.chatId === chatId)
export const TASK_STATUS = {
  offered: { label: 'New', cls: 'is-info' },
  queued: { label: 'Queued', cls: '' },
  running: { label: 'In progress', cls: 'is-live' },
  ready: { label: 'Ready for you', cls: 'is-info' },
  question: { label: 'Needs an answer', cls: 'is-warn' },
  blocked: { label: 'Blocked', cls: 'is-error' },
  failed: { label: 'Failed', cls: 'is-error' },
  done: { label: 'Done', cls: '' },
  closed: { label: 'Closed', cls: '' }
}
export const taskPill = t => t.stopAsk ? { label: 'Stopping…', cls: 'is-warn' } : t.held && t.status === 'question' ? { label: 'Stopped', cls: '' } : TASK_STATUS[t.status] || { label: t.status, cls: '' }
export const stoppable = t => !t.stopAsk && t.kind !== 'ask' && (t.working || ['running', 'queued'].includes(t.status))
// tasks that wait for the user: a result to check, a question, a new ticket to start or not
export const tasksWaitingCount = () => (state.tasks?.tasks || []).filter(t => ['ready', 'question', 'blocked', 'failed', 'offered'].includes(t.status)).length
export const modelLabel = v => state.me?.models.find(m => m.value === v)?.label || v
export const prettyTool = name => name?.startsWith('mcp__')
  ? `${name.split('__')[1].replace(/^claude_ai_/, '')} · ${name.split('__').slice(2).join('__')}`
  : name

const rank = { waiting: 0, running: 1, error: 2, idle: 3 }
const sortChats = () => state.chats.sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || b.updatedAt - a.updatedAt)

function upsertChat (chat) {
  const i = state.chats.findIndex(c => c.id === chat.id)
  i < 0 ? state.chats.push(chat) : Object.assign(state.chats[i], chat)
  sortChats()
}

export function addItems (chatId, list) {
  const arr = state.items[chatId] || (state.items[chatId] = [])
  for (const it of list) {
    if (it.kind === 'tool_result') {
      const tool = arr.find(x => x.id === it.toolUseId)
      if (tool) { tool.result = it.text; tool.isError = it.isError; continue }
    }
    if (!arr.some(x => x.id === it.id)) arr.push({ ...it })
  }
  if (list.some(i => i.kind !== 'user' && !i.sub)) state.streaming[chatId] = ''
}

export async function loadHistory (chatId) {
  const fetched = await api(`/api/chats/${chatId}/messages`)
  const last = fetched.at(-1)?.ts || 0
  const ids = new Set(fetched.map(i => i.id))
  const live = (state.items[chatId] || []).filter(i => !ids.has(i.id) && i.ts > last)
  state.items[chatId] = []
  addItems(chatId, fetched)
  addItems(chatId, live)
  state.streaming[chatId] = ''
}

let loadedBuild
let pplChecked = false
export async function refresh () {
  const [me, chats, approvals] = await Promise.all([api('/api/me'), api('/api/chats'), api('/api/approvals')])
  // A new UI build was deployed while this tab or installed app stayed open: load it instead of running stale code.
  loadedBuild ??= me.build
  if (me.build && loadedBuild && me.build !== loadedBuild) return location.reload()
  state.me = me
  state.usage = me.usage
  state.watchers = Object.fromEntries((me.watchers || []).map(w => [w.key, w]))
  state.brain = me.brain || null
  state.tasks = me.tasks || null
  // PPL sign-in not checked yet in this server run: check it, so an expired one shows up in Needs you
  if (me.brain?.ppl?.enabled && me.brain.ppl.ok === null && !pplChecked) {
    pplChecked = true
    api('/api/ppl/check', { method: 'POST', body: {} }).then(s => { state.brain = s }, () => {})
  }
  state.chats = chats
  sortChats()
  state.approvals = approvals
  state.authed = true
  if (state.route.name === 'chat' && state.route.id) await loadHistory(state.route.id).catch(() => {})
}

let es
export function connect () {
  es?.close()
  es = new EventSource('/api/events')
  const on = (type, fn) => es.addEventListener(type, e => fn(JSON.parse(e.data)))
  es.onopen = () => { state.connected = true; refresh().catch(() => {}) }
  es.onerror = () => {
    state.connected = false
    if (es.readyState === EventSource.CLOSED) setTimeout(() => api('/api/me').then(connect, () => {}), 3000)
  }
  on('chat', upsertChat)
  on('chat_deleted', d => { state.chats = state.chats.filter(c => c.id !== d.id) })
  on('items', d => addItems(d.chatId, d.items))
  on('delta', d => { state.streaming[d.chatId] = (state.streaming[d.chatId] || '') + d.text })
  on('approval', a => { if (!state.approvals.some(x => x.id === a.id)) state.approvals.push(a) })
  on('approval_done', d => { state.approvals = state.approvals.filter(a => a.id !== d.id) })
  on('usage', u => { state.usage = u })
  on('watch', s => { state.watchers[s.key] = s })
  on('brain', s => { state.brain = s })
  on('tasks', s => { state.tasks = s })
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.authed && (!es || es.readyState !== EventSource.OPEN)) connect()
})

export async function enablePush () {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('Push is not available here. On iPhone, add Agent Hub to the Home Screen and open it from there.')
  }
  if (await Notification.requestPermission() !== 'granted') throw new Error('Notification permission was not granted')
  const reg = await navigator.serviceWorker.ready
  const key = Uint8Array.from(atob(state.me.vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } })
}
