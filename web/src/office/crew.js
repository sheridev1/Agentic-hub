// Who is in the office and what each one is doing, from what the app already gets live (store.js). Pure: no Vue, no
// three.js, so tests/office.test.mjs covers it.

export const STEPS = ['Queue', 'Understand', 'Build', 'Checks', 'Review', 'QA', 'Your check', 'Published']
export const SEATS = { builders: 8, answers: 2, alerts: 2, planner: 1, helpers: 6 }
export const STATE = {
  working: { label: 'Working', color: '#2f9e5b' },
  asking: { label: 'Needs you', color: '#e08a00' },
  ready: { label: 'Ready for you', color: '#0071e3' },
  stuck: { label: 'Stuck', color: '#d0342c' },
  queued: { label: 'Waiting to start', color: '#8a8a8f' },
  resting: { label: 'On standby', color: '#8a8a8f' }
}
const SHOWN_DAYS = 3 // finished work older than this waits on the Work page, not at a desk
const HELPER_QUIET_MS = 90e3
const HELPER_MAX_MS = 60 * 60e3

const file = p => String(p || '').split(/[\\/]/).pop()
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s }

// a tool call in plain words
export function doingOf (it) {
  const i = it.input || {}
  const n = it.name || ''
  if (/^(Read|NotebookRead)$/.test(n)) return `Reading ${file(i.file_path)}`
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(n)) return `Editing ${file(i.file_path || i.notebook_path)}`
  if (/^(Grep|Glob)$/.test(n)) return `Searching for ${cut(i.pattern, 32)}`
  if (/^(Agent|Task)$/.test(n)) return `Handed work to ${helperRole(i.subagent_type)}`
  if (n === 'SendMessage') return 'Talking to a specialist'
  if (n === 'Skill') return /code-review$/.test(i.skill || '') ? 'Having the code reviewed' : `Following the ${i.skill || ''} guide`
  if (n === 'mcp__tasks__quick_checks') return 'Running lint and tests'
  if (n === 'mcp__tasks__report_result') return 'Handing in the report'
  if (/db_query$|^mcp__(postgres|staging)/.test(n)) return 'Querying the database'
  if (/^mcp__(playwright|claude-in-chrome)__/.test(n)) return 'Checking in the browser'
  if (/jira/i.test(n)) return 'Looking in Jira'
  if (/^(Bash|PowerShell)$/.test(n)) {
    if (/\b(jest|vitest|npm\s+(run\s+)?test|node --test)/.test(i.command || '')) return 'Running tests'
    if (/\b(eslint|prettier)\b/.test(i.command || '')) return 'Running lint'
    return i.description ? cut(i.description, 60) : `Running ${cut(i.command, 40)}`
  }
  return cut(n.replace(/^mcp__/, '').replace(/_+/g, ' '), 40) || 'Working'
}

export function helperRole (type = '') {
  if (/^qa$/i.test(type)) return 'QA tester'
  if (/backend/i.test(type)) return 'Backend expert'
  if (/frontend/i.test(type)) return 'Frontend expert'
  if (/security/i.test(type)) return 'Security reviewer'
  if (/explore/i.test(type)) return 'Researcher'
  return 'Specialist'
}

// how far a task is on the way from the queue to published
export function stepOf (t) {
  if (t.result?.committed || t.status === 'done') return 7
  if (t.status === 'queued' || t.status === 'offered') return 0
  if (t.status === 'ready') return 6
  const p = t.phase || ''
  if (p === 'code-review') return 4
  if (p === 'QA') return 5
  if (/^(Lint and tests|Running tests)/.test(p)) return 3
  if (/^Changing code|expert working$/.test(p)) return 2
  if (t.qaRuns) return 5
  if (t.reviewRounds) return 4
  if (t.checked) return 3
  return 1
}

const busy = c => c?.status === 'running' || c?.status === 'waiting'
const tools = (items, sub) => (items || []).filter(i => i.kind === 'tool' && !!i.sub === sub)
const line = it => ({ id: it.id, text: doingOf(it), at: it.ts, done: it.result !== undefined, bad: !!it.isError })

function nowDoing (chat, items, streaming, fallback) {
  if (streaming) return 'Writing a message'
  const last = tools(items, false).at(-1)
  if (last && last.result === undefined) return doingOf(last)
  return fallback || (last ? 'Thinking' : 'Getting started')
}

// the sub-agents of one working chat: an unanswered Agent or code-review call, or one whose steps still come in
function helpersOf (chat, items = [], now, parent) {
  const out = new Map()
  const started = items.filter(i => i.kind === 'user' && !i.sub).at(-1)?.ts || 0
  const review = i => i.name === 'Skill' && /code-review$/.test(i.input?.skill || '')
  for (const i of items) {
    if (i.kind !== 'tool' || i.sub || !(/^(Agent|Task)$/.test(i.name) || review(i))) continue
    const steps = items.filter(x => x.sub && x.parent === i.id)
    const open = i.result === undefined && i.ts >= started - 1000 && now - i.ts < HELPER_MAX_MS
    if (!open && !(steps.length && now - steps.at(-1).ts < HELPER_QUIET_MS && i.input?.run_in_background)) continue
    out.set(i.id, { role: review(i) ? 'Code reviewer' : helperRole(i.input?.subagent_type), about: i.input?.description || '', since: i.ts, steps })
  }
  // steps of a sub-agent whose start is not in this list (it was picked up again with a message)
  for (const x of items) {
    if (!x.sub || !x.parent || out.has(x.parent) || items.some(i => i.id === x.parent && i.result !== undefined && !i.input?.run_in_background)) continue
    if (now - x.ts >= HELPER_QUIET_MS) continue
    out.set(x.parent, { role: 'Specialist', about: '', since: x.ts, steps: items.filter(y => y.sub && y.parent === x.parent) })
  }
  return [...out].map(([id, h]) => {
    const steps = h.steps.filter(s => s.kind === 'tool')
    const last = steps.at(-1)
    return {
      id: `helper:${id}`, zone: 'helpers', role: h.role, key: parent.key, title: h.about || parent.title, state: 'working', chatId: chat.id, parent: parent.id,
      doing: last ? (last.result === undefined ? doingOf(last) : 'Thinking') : 'Getting started', recent: steps.slice(-6).map(line), since: h.since
    }
  })
}

// what went wrong in a task so far, as its record has it
export function mistakesOf (t) {
  const n = t.lessonCatches?.length || 0
  return [
    t.status === 'failed' && 'The task failed',
    n && (n === 1 ? 'Repeated a known mistake, caught in code review' : `Repeated ${n} known mistakes, caught in code review`),
    t.qaLast === 'failed' && 'The last QA check failed',
    t.reviewRounds > 1 && `Code review had to run ${t.reviewRounds} times`,
    t.qaRuns > 1 && `QA had to run ${t.qaRuns} times`
  ].filter(Boolean)
}

// s: { chats, tasks, approvals, items, streaming, brain, watchers }; name: { task(t), chat(c) } → { key, text }
export function crewOf (s, now, { name, roles = {} }) {
  const chats = new Map((s.chats || []).map(c => [c.id, c]))
  const tasks = s.tasks?.tasks || []
  const asked = id => (s.approvals || []).filter(a => a.chatId === id).length
  const crew = []
  const person = (over, chat) => {
    const items = s.items?.[chat?.id]
    const on = busy(chat)
    const p = { chatId: chat?.id || '', cost: chat?.costUsd || 0, model: chat?.model || '', at: chat?.updatedAt || 0, recent: tools(items, false).slice(-6).map(line), ...over }
    const n = asked(chat?.id)
    if (n || chat?.status === 'waiting') Object.assign(p, { state: 'asking', doing: 'Waiting for your permission', approvals: n })
    else if (on) Object.assign(p, { state: 'working', doing: nowDoing(chat, items, s.streaming?.[chat.id], over.phase) })
    crew.push(p)
    if (on) crew.push(...helpersOf(chat, items, now, p))
    return p
  }

  // builders: one per task that is being worked on or waits for the user, then the user's own chats
  const REST = { ready: ['ready', 'Finished. Waiting for you to check it'], question: ['asking', 'Has a question for you'], blocked: ['stuck', "Can't go on by itself"], failed: ['stuck', 'Something went wrong'], queued: ['queued', 'Next in line'] }
  const rank = { asking: 1, stuck: 2, ready: 3, queued: 4 }
  const own = tasks.filter(t => t.kind !== 'ask' && (busy(chats.get(t.chatId)) || REST[t.status])).map(t => {
    const chat = chats.get(t.chatId)
    const [state, doing] = REST[t.status] || ['resting', '']
    return { t, chat, state, doing, on: busy(chat), at: chat?.updatedAt || t.createdAt || 0 }
  })
  const mine = (s.chats || []).filter(c => !c.kind || c.kind === 'chat').filter(busy).map(chat => ({ chat, on: true, at: chat.updatedAt }))
  const all = [...own, ...mine].sort((a, b) => b.on - a.on || (rank[a.state] || 9) - (rank[b.state] || 9) || b.at - a.at)
  const seated = all.filter(x => x.on || now - x.at < SHOWN_DAYS * 864e5).slice(0, SEATS.builders)
  for (const { t, chat, state, doing } of seated) {
    if (!t) { const n = name.chat(chat); person({ id: `chat:${chat.id}`, zone: 'builders', role: 'Assistant', key: n.key, title: n.text, state: 'working' }, chat); continue }
    const n = name.task(t)
    const r = t.result || {}
    person({
      id: `task:${t.id}`, taskId: t.id, zone: 'builders', role: 'Builder', key: n.key, title: n.text, state: t.held && t.status === 'question' ? 'resting' : state,
      doing: t.held && t.status === 'question' ? 'You stopped this one' : t.status === 'question' && !r.question && !r.points?.length ? 'Stopped without a report' : doing,
      note: t.error || r.question || r.summary || '', phase: t.phaseLabel || '', step: stepOf(t), since: t.startedAt || 0, mistakes: mistakesOf(t)
    }, chat)
  }

  // the answer desk: the same person whichever question it is; a second one only when two are answered at once
  const asks = tasks.filter(t => t.kind === 'ask' && busy(chats.get(t.chatId))).slice(0, SEATS.answers)
  for (let i = 0; i < Math.max(1, asks.length); i++) {
    const t = asks[i]
    person({ id: `answers:${i}`, zone: 'answers', role: 'Answer agent', key: '', title: t ? name.task(t).text : 'Questions from Google Chat and Jira', state: 'resting', doing: 'Waiting for the next question' }, t && chats.get(t.chatId))
  }

  for (const [key, role, doing] of [['prwatch', 'Pull request watcher', 'Watching your pull requests'], ['pipewatch', 'Build watcher', 'Watching your builds']]) {
    const w = s.watchers?.[key]
    if (!w?.enabled) continue
    const p = person({ id: key, zone: 'alerts', role, key: '', title: doing, state: 'resting', doing: w.checking ? 'Checking Bitbucket' : doing }, chats.get(w.chatId))
    if (!p.chatId) p.chatId = w.chatId || ''
    if (w.lastError && p.state === 'resting') Object.assign(p, { state: 'stuck', doing: 'The last check failed', note: w.lastError })
  }

  if (s.brain?.enabled !== false && s.brain) person({ id: 'planner', zone: 'planner', role: 'Daily planner', key: '', title: 'Plans your day', state: 'resting', doing: 'Keeping an eye on the day' }, chats.get(s.brain.day?.brainChatId))
  for (const c of s.chats || []) if (busy(c) && (c.kind === 'poster' || /^brain-/.test(c.kind || ''))) person({ id: `chat:${c.id}`, zone: 'helpers', role: roles[c.kind] || 'Specialist', key: '', title: name.chat(c).text, state: 'working' }, c)

  let helpers = 0
  return { crew: crew.filter(p => p.zone !== 'helpers' || ++helpers <= SEATS.helpers), more: all.length - seated.length }
}

// everyone keeps their desk while they are here; a newcomer takes the first free one of their zone
export function seatCrew (before, crew) {
  const seats = new Map()
  const taken = new Set()
  for (const p of crew) { const s = before.get(p.id); if (s) { seats.set(p.id, s); taken.add(s) } }
  for (const p of crew) {
    if (seats.has(p.id)) continue
    for (let i = 0; i < SEATS[p.zone]; i++) { const s = `${p.zone}:${i}`; if (!taken.has(s)) { seats.set(p.id, s); taken.add(s); break } }
  }
  return seats
}

// Walking: a grid of the floor with the furniture blocked, and the shortest way over it (A*, 8 directions)
export function makeGrid ({ x0, x1, z0, z1, cell = 0.25 }, boxes, pad = 0.28) {
  const w = Math.round((x1 - x0) / cell)
  const h = Math.round((z1 - z0) / cell)
  const blocked = new Uint8Array(w * h)
  const mid = (i, j) => ({ x: x0 + (i + 0.5) * cell, z: z0 + (j + 0.5) * cell })
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const { x, z } = mid(i, j)
    if (i < 1 || j < 1 || i >= w - 1 || j >= h - 1 || boxes.some(b => x > b.x0 - pad && x < b.x1 + pad && z > b.z0 - pad && z < b.z1 + pad)) blocked[j * w + i] = 1
  }
  const at = (x, z) => [Math.min(w - 1, Math.max(0, Math.floor((x - x0) / cell))), Math.min(h - 1, Math.max(0, Math.floor((z - z0) / cell)))]
  const free = (x, z) => x > x0 && x < x1 && z > z0 && z < z1 && !blocked[at(x, z)[1] * w + at(x, z)[0]]
  // the nearest free cell, ring by ring
  const open = (x, z) => {
    const [i, j] = at(x, z)
    let best = -1
    let d = Infinity
    for (let r = 0; r < Math.max(w, h) && best < 0; r++) for (let b = Math.max(0, j - r); b <= Math.min(h - 1, j + r); b++) for (let a = Math.max(0, i - r); a <= Math.min(w - 1, i + r); a++) {
      const q = (a - i) ** 2 + (b - j) ** 2
      if (Math.max(Math.abs(a - i), Math.abs(b - j)) === r && !blocked[b * w + a] && q < d) { best = b * w + a; d = q }
    }
    return best
  }
  function path (from, to) {
    const s = open(from.x, from.z)
    const e = open(to.x, to.z)
    if (s < 0 || e < 0) return []
    const [ex, ey] = [e % w, Math.floor(e / w)]
    const g = new Float32Array(w * h).fill(Infinity)
    const f = new Float32Array(w * h).fill(Infinity)
    const back = new Int32Array(w * h).fill(-1)
    const todo = new Set([s])
    g[s] = 0
    while (todo.size) {
      let c = -1
      for (const n of todo) if (c < 0 || f[n] < f[c]) c = n
      if (c === e) break
      todo.delete(c)
      const [cx, cy] = [c % w, Math.floor(c / w)]
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const [nx, ny] = [cx + dx, cy + dy]
        const n = ny * w + nx
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= w || ny >= h || blocked[n] || (dx && dy && (blocked[cy * w + nx] || blocked[ny * w + cx]))) continue
        const cost = g[c] + (dx && dy ? 1.414 : 1)
        if (cost < g[n] - 1e-4) { g[n] = cost; f[n] = cost + Math.hypot(nx - ex, ny - ey); back[n] = c; todo.add(n) }
      }
    }
    if (g[e] === Infinity) return []
    const cells = []
    for (let c = e; c >= 0; c = back[c]) cells.unshift(mid(c % w, Math.floor(c / w)))
    // straight lines where nothing is in the way
    const clear = (a, b) => { const n = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / (cell / 2)); for (let k = 0; k <= n; k++) if (!free(a.x + (b.x - a.x) * k / n, a.z + (b.z - a.z) * k / n)) return false; return true }
    const out = []
    for (let i = 0; i < cells.length - 1;) { let j = cells.length - 1; while (j > i + 1 && !clear(cells[i], cells[j])) j--; out.push(cells[j]); i = j }
    return out.length ? out : cells
  }
  return { free, path }
}
