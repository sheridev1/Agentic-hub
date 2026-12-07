// Shared plumbing for the background watchers (PR comments, pipelines): a timer polls Bitbucket
// without spending model tokens, and only when something happened posts it into the watcher's own
// agent chat, which digests it; the agent's reply is pushed to the phone.
import * as agent from './agent.js'
import { notify } from './notify.js'
import { load, save } from './store.js'

export const watchers = new Map()

// While the Brain is on it takes the watchers' news instead of their own chats (one voice).
// router(key, text, ids) returns true when it took the message.
let router = null
export const setRouter = fn => { router = fn }

// key: the chat kind, the data/<key>.json file and the id in /api/watchers/<key>
// scan({ prev, initial, since, memo }) → { prs, message?, ids?, notice? }; prs replaces the saved
//   per-PR state only when the scan succeeds; memo is kept across scans for the watcher's own use.
// view(entry) → extra per-PR fields for the UI.
export function createWatcher ({ key, title, opts, repo, failTitle, updateTitle, scan, view = () => ({}) }) {
  let state = { enabled: false, chatId: null, since: 0, lastCheck: 0, lastError: '', notice: '', prs: {}, memo: {}, ...load(`${key}.json`, {}) }
  let checking = false
  let timer

  const status = () => ({
    key,
    title,
    enabled: state.enabled,
    chatId: state.chatId,
    intervalMinutes: opts.intervalMinutes,
    lastCheck: state.lastCheck,
    lastError: state.lastError,
    notice: state.notice || '',
    checking,
    prs: Object.entries(state.prs).map(([id, p]) => ({ id: Number(id), title: p.title, url: p.url, ...view(p) })).sort((a, b) => b.id - a.id)
  })

  function changed () {
    save(`${key}.json`, state)
    agent.bus.emit('event', { type: 'watch', data: status() })
  }

  const schedule = () => {
    clearInterval(timer)
    if (state.enabled) timer = setInterval(() => check().catch(e => console.error(`${key}:`, e.message)), opts.intervalMinutes * 60e3)
  }

  agent.bus.on('event', e => {
    if (e.type !== 'chat_deleted' || e.data.id !== state.chatId) return
    Object.assign(state, { chatId: null, enabled: false })
    schedule()
    changed()
  })

  async function ensureChat () {
    if (agent.getChat(state.chatId)) return state.chatId
    const chat = await agent.createChat({ title, repo: repo.name, model: opts.model, permissionMode: 'default', worktree: false, kind: key })
    state.chatId = chat.id
    return chat.id
  }

  async function setEnabled (on) {
    if (on === state.enabled) return status()
    state.enabled = on
    if (on) {
      Object.assign(state, { since: Date.now(), lastCheck: 0, lastError: '', notice: '', prs: {}, memo: {} })
      await ensureChat()
      check().catch(e => console.error(`${key}:`, e.message))
    }
    schedule()
    changed()
    return status()
  }

  async function check () {
    if (!state.enabled || checking) return status()
    checking = true
    changed()
    try {
      state.memo ||= {}
      const out = await scan({ prev: state.prs, initial: !state.lastCheck, since: state.since, memo: state.memo })
      state.prs = out.prs
      state.lastCheck = Date.now()
      state.lastError = ''
      state.fails = 0
      state.notice = out.notice || ''
      if (out.message) await deliver(out.message, out.ids || [])
    } catch (e) {
      // a network blip (already retried inside the request) waits for the next check before it alerts
      state.fails = (state.fails || 0) + 1
      if (e.network && state.fails < 2) console.error(`${key}: ${e.message} (will alert if the next check fails too)`)
      else {
        if (!state.lastError) notify({ title: failTitle, body: e.message, chatId: state.chatId })
        state.lastError = e.message
      }
    } finally {
      checking = false
      changed()
    }
    return status()
  }

  async function deliver (text, ids) {
    try {
      if (router?.(key, text, ids)) return
      agent.send(await ensureChat(), text)
    } catch (e) {
      // e.g. the session failed to start: still tell the user, just without the agent's digest
      notify({ title: updateTitle, body: `${ids.length ? `New activity on ${ids.map(i => `#${i}`).join(', ')}. ` : ''}Not summarised: ${e.message}`, chatId: state.chatId })
    }
  }

  function start () {
    schedule()
    if (state.enabled) setTimeout(() => check().catch(e => console.error(`${key}:`, e.message)), 10e3)
  }

  const w = { key, title, updateTitle, status, setEnabled, check, start }
  watchers.set(key, w)
  return w
}

// Shared formatting
export const clip = (s, n) => {
  const t = String(s || '').trim().replace(/\n{3,}/g, '\n\n')
  return t.length > n ? t.slice(0, n) + '…' : t
}
export const oneLine = (s, n) => clip(String(s || '').replace(/\s+/g, ' '), n)
// "tenant=fams fix: fm-8270 #time 1h 30m event start…" → "FM-8270 · event start…" (same rule as prTitle in web/src/store.js)
export const shortTitle = t => {
  const m = String(t || '').match(/^(?:tenant=\S+\s+)?\w+:\s*(fm-\d+)\s*(?:#time\s+(?:\d+(?:\.\d+)?[hm]\s*)+)?(.*)$/i)
  return m && m[2].trim() ? `${m[1].toUpperCase()} · ${m[2].trim()}` : t
}
export const prHead = (id, p) => `### [#${id} ${oneLine(shortTitle(p.title), 100)}](${p.url})`
