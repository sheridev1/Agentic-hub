// The tickets dashboard: one row per Jira ticket of the user's, and where it is. The stage is the team's workflow
// status in Jira, moved on when a PR shows the ticket is further along than Jira says (a PR open: in review at least;
// merged: on the way). Each row also says what Agent Hub is doing on it and whether it waits for the user.
import { load } from './store.js'

// the team's workflow, in order; "On hold" sits outside it
export const STAGES = [
  { id: 'todo', label: 'To do' },
  { id: 'dev', label: 'In development' },
  { id: 'review', label: 'In review' },
  { id: 'testing', label: 'Preview testing' },
  { id: 'merge', label: 'Ready to merge' },
  { id: 'shipping', label: 'Merged' },
  { id: 'done', label: 'Done' },
  { id: 'hold', label: 'On hold' }
]
const ORDER = Object.fromEntries(STAGES.map((s, i) => [s.id, i]))
export const DONE_DAYS = 14

// A Jira status of the team's workflow (FM: Backlog, In Progress, Preview Testing, Ready for Dev Merge, Develop
// Testing, Staging Testing, Ready for UAT merge, Ready for Release, Released…) as a stage. One not listed here goes by
// its category: new is to do, done is done, anything else is in development.
export function jiraStage (name = '', category = '') {
  const s = name.toLowerCase()
  if (category === 'done') return 'done'
  if (/block|hold|internal|infra/.test(s)) return 'hold'
  if (/re-?open/.test(s)) return 'dev'
  if (/preview/.test(s)) return 'testing'
  if (/ready for dev merge/.test(s)) return 'merge'
  if (/develop testing|staging|uat|release/.test(s)) return 'shipping'
  if (/review/.test(s)) return 'review'
  if (/progress|develop/.test(s)) return 'dev'
  if (category === 'new' || /backlog|to ?do|design|open|selected/.test(s)) return 'todo'
  return 'dev'
}

const PRIORITY = { highest: 0, high: 1, medium: 2, low: 3, lowest: 4 }
const LIVE_TASK = ['offered', 'queued', 'running', 'ready', 'question', 'blocked', 'failed']
const keyRe = key => new RegExp(`(^|[^a-z0-9])${key}([^0-9]|$)`, 'i')

// what the user has to do on a ticket, from its task and its PRs (empty: nothing)
function waitingOnYou (task, prs) {
  const out = []
  if (task && !task.working) {
    if (task.status === 'offered') out.push('New for you: start it, investigate first, or not now')
    if (task.status === 'ready') out.push(task.gate?.ok ? 'Ready to check and ship' : 'The builder finished: check its report')
    if (task.status === 'question') out.push(task.held ? 'You stopped the builder: start it again or close it' : 'The builder has a question')
    if (task.status === 'blocked') out.push('The builder is blocked')
    if (task.status === 'failed') out.push('The builder failed')
  }
  for (const p of prs.filter(x => x.state === 'OPEN')) {
    if (p.changes.length) out.push(`PR #${p.id}: changes requested by ${p.changes.join(', ')}`)
    if (p.pipeline === 'FAILED' || p.pipeline === 'ERROR') out.push(`PR #${p.id}: pipeline failed`)
  }
  return out
}

// input: tasks.boardData() plus the PR and pipeline watchers' files
export function build ({ tickets = [], done = [], tasks = [], ticketsAt = 0, ticketsError = '', jira = true, prs = load('prwatch.json', {}).prs || {}, pipes = load('pipewatch.json', {}).prs || {}, now = Date.now() } = {}) {
  const byKey = new Map()
  const add = (k, from) => { if (k?.key && !byKey.has(k.key.toUpperCase())) byKey.set(k.key.toUpperCase(), { ...k, key: k.key.toUpperCase(), from }) }
  for (const k of tickets) add(k, 'open')
  for (const k of done) if (now - Date.parse(k.updated || 0) <= DONE_DAYS * 86400e3) add(k, 'done')
  // a ticket a live task works on that Jira did not list (assigned to someone else since, say)
  for (const t of tasks.filter(t => t.ticketKey && LIVE_TASK.includes(t.status))) {
    add({ key: t.ticketKey, summary: t.ticketInfo?.summary || t.ticketTitle || t.title, status: t.ticketInfo?.status || '', priority: t.ticketInfo?.priority, type: t.ticketInfo?.type, labels: t.ticketInfo?.labels || [] }, 'task')
  }

  const rows = [...byKey.values()].map(k => {
    const re = keyRe(k.key)
    // its newest live task, else its newest task
    const mine = tasks.filter(t => t.ticketKey === k.key && t.kind !== 'ask').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    const task = mine.find(t => LIVE_TASK.includes(t.status)) || mine[0] || null
    // PRs: the open ones the PR watcher follows, and ones a task opened (which may be merged or declined by now)
    const list = new Map()
    for (const [id, p] of Object.entries(prs)) {
      if (!re.test(`${p.title || ''} ${p.branch || ''}`)) continue
      const reviews = Object.values(p.reviews || {})
      list.set(Number(id), {
        id: Number(id), url: p.url, title: p.title, state: 'OPEN',
        approvals: reviews.filter(r => r.state === 'approved').map(r => r.name),
        changes: reviews.filter(r => r.state === 'changes_requested').map(r => r.name),
        comments: p.comments?.length || 0
      })
    }
    for (const t of mine.filter(t => t.pr && !list.has(Number(t.pr)))) {
      list.set(Number(t.pr), { id: Number(t.pr), url: t.prUrl, title: t.prTitle || '', state: t.prState || 'OPEN', approvals: t.merge?.approvals || [], changes: [], comments: 0 })
    }
    const prList = [...list.values()].map(p => {
      const pipe = pipes[p.id] || {}
      return { ...p, pipeline: pipe.state || '', pipelineUrl: pipe.pipelineUrl || '', preview: pipe.previewUp ? pipe.preview : '' }
    }).sort((a, b) => b.id - a.id)

    let stage = k.status ? jiraStage(k.status, k.statusCategory) : task && ['running', 'queued'].includes(task.status) ? 'dev' : 'todo'
    const open = prList.some(p => p.state === 'OPEN')
    const merged = prList.some(p => p.state === 'MERGED')
    if (stage !== 'hold' && stage !== 'done') {
      if (open && ORDER[stage] < ORDER.review) stage = 'review'
      else if (!open && merged && ORDER[stage] < ORDER.shipping) stage = 'shipping'
      else if (stage === 'todo' && task && (task.working || ['running', 'queued'].includes(task.status))) stage = 'dev'
    }
    const needs = waitingOnYou(task, prList)
    return {
      key: k.key,
      summary: k.summary || '',
      url: k.url || '',
      status: k.status || '',
      priority: k.priority || '',
      type: k.type || '',
      labels: k.labels || [],
      updated: k.updated ? Date.parse(k.updated) : task?.createdAt || 0,
      stage,
      needs,
      task: task && {
        id: task.id, chatId: task.chatId || '', status: task.status, held: !!task.held, stopping: !!task.stopAsk, working: !!task.working, phase: task.phaseLabel || '',
        mode: task.mode || '', costUsd: task.costUsd || 0, live: LIVE_TASK.includes(task.status)
      },
      prs: prList
    }
  })

  const rank = r => [r.needs.length ? 0 : 1, PRIORITY[r.priority.toLowerCase()] ?? 5, -r.updated]
  rows.sort((a, b) => {
    const x = rank(a); const y = rank(b)
    return ORDER[a.stage] - ORDER[b.stage] || x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
  })
  return {
    stages: STAGES.map(s => ({ ...s, count: rows.filter(r => r.stage === s.id).length })),
    needsYou: rows.filter(r => r.needs.length).length,
    working: rows.filter(r => r.task?.working || r.task?.status === 'running').length,
    rows,
    doneDays: DONE_DAYS,
    ticketsAt,
    ticketsError,
    jira
  }
}
