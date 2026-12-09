// Real token use, read from Claude Code's own session logs (~/.claude/projects/**/*.jsonl). Every model call is
// logged with its usage; one call can be logged on several lines (one per content block), so a call counts once,
// by its message id. A session belongs to Agent Hub's flow when Agent Hub's chat for it is a task chat, has a Brain
// role or a watcher kind; other sessions are manual work (Claude Code in the terminal, or an ordinary Agent Hub chat).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { listChats } from './agent.js'
import { dataDir, root } from './config.js'

const PROJECTS = path.join(os.homedir(), '.claude', 'projects')
const FLOW = { brain: 'Brain', task: 'Task chats', 'brain-reader': 'Readers', 'brain-verifier': 'Verifier', 'brain-builder': 'Builders', 'brain-checker': 'Checker', 'brain-qa': 'Preview QA', 'brain-learner': 'Learner', 'brain-reviewer': 'Reviewer', prwatch: 'PR watcher', pipewatch: 'Pipeline watcher' }
const TICKET = /\bfm-\d+\b/i
// Price-weighted size in input-token equivalents, using Anthropic's usual price ratios: a cache read costs 0.1x an
// input token, a 5-minute cache write 1.25x, a 1-hour cache write 2x, an output token 5x. Same ratios for every model.
const weigh = s => s.input + 1.25 * s.cacheWrite5m + 2 * s.cacheWrite1h + 0.1 * s.cacheRead + 5 * s.output

function sessionFiles () {
  const out = []
  for (const dir of fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : []) {
    const d = path.join(PROJECTS, dir)
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f)
      if (f.endsWith('.jsonl')) out.push(p)
      else if (fs.existsSync(path.join(p, 'subagents'))) for (const g of fs.readdirSync(path.join(p, 'subagents'))) if (g.endsWith('.jsonl')) out.push(path.join(p, 'subagents', g))
    }
  }
  return out
}

// one file → its sessions' calls: { sessionId, ts, model, entry, cwd, branch, tokens }
// Which ticket a session worked on. A session that commits splits at each commit: the calls before a git commit
// belong to the ticket that commit names (calls after the last commit, such as pushing, to that last ticket).
// A session without commits belongs to the one ticket of its branch, or of its first prompt.
const COMMIT_KEY = /git commit[\s\S]{0,600}?\b(fm-\d+)\b/gi
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text).join('\n') : ''
const hintOf = (hints, id) => { if (!hints.has(id)) hints.set(id, { commits: new Set(), prompt: null, events: [] }); return hints.get(id) }

async function readFile (file, since, seen, sessions, hints) {
  if (fs.statSync(file).mtimeMs < since) return
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    const sid = () => (line.match(/"sessionId":"([^"]+)"/) || [])[1] || path.basename(file, '.jsonl')
    // a commit the agent ran (a tool call), not one mentioned in a prompt or an output
    if (line.includes('git commit') && line.includes('"tool_use"')) {
      const keys = [...new Set([...line.matchAll(COMMIT_KEY)].map(m => m[1].toUpperCase()))]
      const ts = Date.parse((line.match(/"timestamp":"([^"]+)"/) || [])[1] || '')
      if (keys.length && ts >= since) {
        const h = hintOf(hints, sid())
        keys.forEach(k => h.commits.add(k))
        h.events.push({ ts, keys })
      }
    }
    if (line.includes('"type":"user"')) {
      const h = hintOf(hints, sid())
      if (h.prompt === null) {
        try {
          const text = textOf(JSON.parse(line).message?.content)
          if (text.trim()) h.prompt = new Set((text.slice(0, 3000).match(/\bfm-\d+\b/gi) || []).map(k => k.toUpperCase()))
        } catch {}
      }
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    const m = j.message
    const u = m?.usage
    const ts = Date.parse(j.timestamp || '')
    if (!u || !m.id || !(ts >= since) || seen.has(m.id) || m.model === '<synthetic>') continue
    seen.add(m.id)
    const id = j.sessionId || path.basename(file, '.jsonl')
    const s = sessions.get(id) || { id, start: ts, end: ts, entry: j.entrypoint || '', cwd: j.cwd || '', branches: new Set(), models: {}, calls: 0, input: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 }
    s.start = Math.min(s.start, ts)
    s.end = Math.max(s.end, ts)
    if (j.gitBranch) s.branches.add(j.gitBranch)
    s.models[m.model] = (s.models[m.model] || 0) + 1
    s.calls++
    s.input += u.input_tokens || 0
    s.cacheWrite += u.cache_creation_input_tokens || 0
    // a write without the split is counted as a 5-minute write (the cheaper one), so nothing is overstated
    const w1h = u.cache_creation?.ephemeral_1h_input_tokens || 0
    s.cacheWrite1h += w1h
    s.cacheWrite5m += (u.cache_creation_input_tokens || 0) - w1h
    s.cacheRead += u.cache_read_input_tokens || 0
    s.output += u.output_tokens || 0
    sessions.set(id, s)
    hintOf(hints, id).events.push({ ts, call: { input: u.input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, cacheWrite1h: w1h, cacheWrite5m: (u.cache_creation_input_tokens || 0) - w1h, cacheRead: u.cache_read_input_tokens || 0, output: u.output_tokens || 0 } })
  }
}

// a manual session's tokens per ticket, split at its commits (see above); null when it never committed
function splitAtCommits (h) {
  if (!h?.events.some(e => e.keys)) return null
  const zero = () => ({ input: 0, cacheWrite: 0, cacheWrite1h: 0, cacheWrite5m: 0, cacheRead: 0, output: 0 })
  const plus = (a, b, share = 1) => { for (const k of Object.keys(a)) a[k] += b[k] * share }
  const out = new Map()
  let acc = zero()
  let last = null
  const give = (keys, part) => keys.forEach(k => { if (!out.has(k)) out.set(k, zero()); plus(out.get(k), part, 1 / keys.length) })
  for (const e of [...h.events].sort((a, b) => a.ts - b.ts)) {
    if (e.call) plus(acc, e.call)
    else { give(e.keys, acc); acc = zero(); last = e.keys }
  }
  if (last) give(last, acc)
  return out
}

// Agent Hub's chats, including deleted ones still named in the audit log, and the builder tasks' tickets
function agentHubIndex () {
  const chats = new Map(listChats().map(c => [c.id, c]))
  const taskTicket = new Map()
  const tasks = new Map()
  const dir = path.join(dataDir, 'brain')
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^day-.*\.json$/.test(f)) : []) {
    try {
      for (const t of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).tasks || []) {
        const info = { task: t.id, ticket: (t.ticket || (t.title.match(TICKET) || [])[0] || '').toUpperCase(), status: t.status, title: t.title }
        tasks.set(t.id, info)
        for (const id of [t.chatId, t.checkerChatId]) if (id) taskTicket.set(id, info)
      }
    } catch {}
  }
  // every run of a task, also the ones a restart replaced: each builder and checker chat names its task
  for (const c of chats.values()) if (c.meta?.taskId && tasks.has(c.meta.taskId)) taskTicket.set(c.id, tasks.get(c.meta.taskId))
  return { chats, taskTicket }
}

const sum = (list, k) => list.reduce((n, s) => n + s[k], 0)
const totals = list => {
  const t = { sessions: list.length, calls: sum(list, 'calls'), input: sum(list, 'input'), cacheWrite: sum(list, 'cacheWrite'), cacheRead: sum(list, 'cacheRead'), output: sum(list, 'output') }
  return { ...t, fresh: t.input + t.cacheWrite + t.output, all: t.input + t.cacheWrite + t.cacheRead + t.output, weighted: Math.round(list.reduce((n, x) => n + weigh(x), 0)) }
}
const median = xs => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2) }

let cache = null
export async function report ({ days = 14 } = {}) {
  if (cache && cache.days === days && Date.now() - cache.at < 5 * 60e3) return cache.data
  const since = Date.now() - days * 864e5
  const seen = new Set()
  const sessions = new Map()
  const hints = new Map()
  for (const f of sessionFiles()) await readFile(f, since, seen, sessions, hints).catch(() => {})
  const { chats, taskTicket } = agentHubIndex()
  const agentHubDir = path.resolve(root).toLowerCase()
  const one = set => set && set.size === 1 ? [...set][0] : null

  const flow = []; const manual = []; const building = []
  for (const s of sessions.values()) {
    const chat = chats.get(s.id)
    const kind = chat?.kind || (s.entry === 'sdk-ts' ? 'chat' : '')
    s.role = FLOW[kind] || ''
    const h = hints.get(s.id) || { commits: new Set(), prompt: null }
    const fromBranch = new Set([...s.branches].map(b => (b.match(TICKET) || [])[0]).filter(Boolean).map(k => k.toUpperCase()))
    s.ticket = one(h.commits) || one(fromBranch) || one(h.prompt)
    s.tickets = s.ticket ? [s.ticket] : []
    s.committed = h.commits.size > 0
    const tt = taskTicket.get(s.id)
    if (tt?.ticket) { s.task = tt; s.ticket = tt.ticket }
    if (s.role) flow.push(s)
    else if (path.resolve(s.cwd || '.').toLowerCase().startsWith(agentHubDir)) building.push(s)
    else manual.push(s)
  }

  // per ticket: the Brain flow's builder + checker sessions per task, and manual sessions grouped by the ticket in their branch
  const flowTasks = new Map()
  for (const s of flow) if (s.task && ['Builders', 'Checker'].includes(s.role)) {
    const t = flowTasks.get(s.task.task) || { ticket: s.task.ticket, status: s.task.status, fresh: 0, all: 0, weighted: 0 }
    t.weighted += weigh(s)
    t.fresh += s.input + s.cacheWrite + s.output
    t.all += s.input + s.cacheWrite + s.cacheRead + s.output
    flowTasks.set(s.task.task, t)
  }
  const manualTickets = new Map()
  for (const s of manual) if (s.tickets.length === 1) {
    const t = manualTickets.get(s.tickets[0]) || { ticket: s.tickets[0], sessions: 0, fresh: 0, all: 0, weighted: 0 }
    t.weighted += weigh(s)
    t.sessions++
    t.fresh += s.input + s.cacheWrite + s.output
    t.all += s.input + s.cacheWrite + s.cacheRead + s.output
    manualTickets.set(s.tickets[0], t)
  }
  const done = [...flowTasks.values()].filter(t => t.status === 'done')

  // ticket by ticket: what manual sessions spent on it, and what the flow's builders and checkers spent on it
  const add = (o, s) => {
    o.fresh += s.input + s.cacheWrite + s.output
    o.all += s.input + s.cacheWrite + s.cacheRead + s.output
    o.weighted += weigh(s)
    o.first = Math.min(o.first, s.start)
  }
  const blank = () => ({ sessions: 0, fresh: 0, all: 0, weighted: 0, first: Infinity })
  const byTicket = new Map()
  const row = k => { if (!byTicket.has(k)) byTicket.set(k, { ticket: k, manual: { ...blank(), committed: false }, flow: { ...blank(), runs: 0, statuses: new Set(), tasks: new Set(), titles: new Set() } }); return byTicket.get(k) }
  for (const s of manual) {
    const parts = splitAtCommits(hints.get(s.id))
    if (parts) for (const [k, part] of parts) { const r = row(k).manual; r.sessions++; r.committed = true; add(r, { ...part, start: s.start }) }
    else if (s.ticket) { const r = row(s.ticket).manual; r.sessions++; add(r, s) }
  }
  for (const s of flow) if (s.task?.ticket && ['Builders', 'Checker'].includes(s.role)) {
    const r = row(s.task.ticket).flow
    r.sessions++
    if (s.role === 'Builders') r.runs++
    r.statuses.add(s.task.status)
    r.tasks.add(s.task.task)
    r.titles.add(`${s.task.title} (${s.task.status})`)
    add(r, s)
  }
  const tickets = [...byTicket.values()].map(t => ({
    ticket: t.ticket,
    both: t.manual.sessions > 0 && t.flow.sessions > 0,
    manual: t.manual.sessions ? { sessions: t.manual.sessions, committed: t.manual.committed, fresh: t.manual.fresh, all: t.manual.all, weighted: Math.round(t.manual.weighted), first: t.manual.first } : null,
    flow: t.flow.sessions ? { sessions: t.flow.sessions, runs: t.flow.runs, tasks: t.flow.tasks.size, statuses: [...t.flow.statuses], titles: [...t.flow.titles], fresh: t.flow.fresh, all: t.flow.all, weighted: Math.round(t.flow.weighted), first: t.flow.first } : null
  })).sort((a, b) => (b.both - a.both) || (Math.min(b.manual?.first ?? Infinity, b.flow?.first ?? Infinity) - Math.min(a.manual?.first ?? Infinity, a.flow?.first ?? Infinity)))

  const roles = {}
  for (const s of flow) (roles[s.role] ||= []).push(s)
  const byDay = {}
  for (const [group, list] of [['flow', flow], ['manual', manual]]) {
    for (const s of list) {
      const d = new Date(s.start).toLocaleDateString('en-CA')
      byDay[d] ||= { flow: 0, manual: 0 }
      byDay[d][group] += s.input + s.cacheWrite + s.output
    }
  }

  const data = {
    at: Date.now(),
    days,
    from: since,
    source: 'Claude Code session logs (~/.claude/projects), each model call counted once by message id',
    tickets,
    flow: totals(flow),
    manual: totals(manual),
    building: totals(building),
    roles: Object.fromEntries(Object.entries(roles).map(([r, list]) => [r, totals(list)]).sort((a, b) => b[1].fresh - a[1].fresh)),
    perTask: {
      flowTasks: flowTasks.size,
      flowDone: done.length,
      flowMedianFresh: median(done.map(t => t.fresh)),
      flowMedianAll: median(done.map(t => t.all)),
      flowMedianWeighted: Math.round(median(done.map(t => t.weighted))),
      flowDoneList: done.map(t => ({ ticket: t.ticket, fresh: t.fresh, all: t.all, weighted: Math.round(t.weighted) })),
      manualTickets: manualTickets.size,
      manualMedianFresh: median([...manualTickets.values()].map(t => t.fresh)),
      manualMedianAll: median([...manualTickets.values()].map(t => t.all)),
      manualMedianWeighted: Math.round(median([...manualTickets.values()].map(t => t.weighted))),
      manualList: [...manualTickets.values()].map(t => ({ ticket: t.ticket, sessions: t.sessions, fresh: t.fresh, all: t.all, weighted: Math.round(t.weighted) })),
      manualMedianSessions: median([...manualTickets.values()].map(t => t.sessions))
    },
    byDay: Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v }))
  }
  cache = { days, at: Date.now(), data }
  return data
}
