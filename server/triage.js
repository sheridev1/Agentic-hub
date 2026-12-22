// Triage of unassigned bugs (the user's decision, 2026-12-13). Plain code finds the project's unassigned bugs that
// aren't migration or architecture work; the answer agent (read-only, cents) reads each one, says what it is, where it
// lives and how big it is (tasks.js fromTriage). A bug that turned up after triage started, and that the answer agent
// calls small and clear, gets a builder by itself (at most autoStartPerDay a day); every other one waits on its card
// for the user's Start builder. The older backlog is triaged a few a day, highest priority first. Nothing is changed
// in Jira: the tickets stay unassigned, and Agent Hub neither moves them, logs time on them nor comments on them.
import { config } from './config.js'
import * as jira from './jira.js'
import { load, save } from './store.js'

export const DEFAULTS = {
  enabled: true,
  everyMinutes: 10,
  project: 'FM',
  types: ['Bug'],
  statuses: ['Backlog', 'To Do', 'Dev Ready'],
  skipLabels: ['RMS-Migration', 'Legacy-Source-PHP', 'ready-for-architect', 'External-Dep'], // migration and architecture work
  backlogPerDay: 5, // older bugs triaged a day
  autoStartPerDay: 2 // builders started by themselves a day, on new small and clear bugs
}
const quote = s => `"${String(s).replace(/"/g, '\\"')}"`
export const jqlFor = c => `project = ${c.project} AND assignee is EMPTY AND issuetype in (${c.types.map(quote).join(', ')}) AND statusCategory != Done` +
  ` AND status in (${c.statuses.map(quote).join(', ')})` +
  (c.skipLabels?.length ? ` AND (labels is EMPTY OR labels not in (${c.skipLabels.map(quote).join(', ')}))` : '') +
  ' ORDER BY priority DESC, created DESC'

const FIELDS = ['summary', 'status', 'priority', 'issuetype', 'created', 'labels', 'reporter']
let st = { startedAt: 0, seen: [], day: '', backlogToday: 0, autoToday: 0, lastCheck: 0, lastError: '', found: 0, ...load('triage.json', {}) }
let checking = false
export const status = () => ({ startedAt: st.startedAt, lastCheck: st.lastCheck, lastError: st.lastError, found: st.found, backlogToday: st.backlogToday, autoToday: st.autoToday, day: st.day })

const dayOf = ts => new Date(ts).toLocaleDateString('en-CA')
function newDay (now) {
  const today = dayOf(now)
  if (st.day !== today) Object.assign(st, { day: today, backlogToday: 0, autoToday: 0 })
}

// Which of the bugs found to triage now (pure). Bugs created since triage started: all of them. Older ones: up to
// backlogLeft, in the search's order (highest priority, then newest). Each bug once.
export function pick (issues, { seen, startedAt, backlogLeft }) {
  const fresh = issues.filter(i => !seen.has(i.key))
  const isNew = i => Date.parse(i.fields?.created) >= startedAt
  return [
    ...fresh.filter(isNew).map(i => ({ issue: i, isNew: true })),
    ...fresh.filter(i => !isNew(i)).slice(0, Math.max(0, backlogLeft)).map(i => ({ issue: i, isNew: false }))
  ]
}

export const toBug = (i, isNew, site = config.jira.site) => ({
  key: i.key, summary: i.fields?.summary || '', status: i.fields?.status?.name || '', priority: i.fields?.priority?.name || '',
  type: i.fields?.issuetype?.name || 'Bug', labels: i.fields?.labels || [], reporter: i.fields?.reporter?.displayName || '',
  created: i.fields?.created || '', isNew, url: `${site}/browse/${i.key}`
})

// One check. onBug(bug) gets each bug picked (tasks.js fromTriage).
export async function check ({ cfg, onBug, now = Date.now() }) {
  if (checking || !cfg?.enabled || !jira.hasToken()) return status()
  checking = true
  try {
    newDay(now)
    st.startedAt ||= now // bugs from here on are new: only those may get a builder by themselves
    const issues = await jira.searchAll(jqlFor(cfg), FIELDS, 300)
    const seen = new Set(st.seen)
    const picked = pick(issues, { seen, startedAt: st.startedAt, backlogLeft: cfg.backlogPerDay - st.backlogToday })
    for (const { issue, isNew } of picked) {
      seen.add(issue.key)
      if (!isNew) st.backlogToday++
      try { await onBug?.(toBug(issue, isNew)) } catch (e) { console.error(`triage: ${issue.key}:`, e.message) }
    }
    Object.assign(st, { seen: [...seen].slice(-3000), lastCheck: now, lastError: '', found: st.found + picked.length })
  } catch (e) {
    Object.assign(st, { lastCheck: now, lastError: e.message })
  } finally {
    checking = false
    save('triage.json', st)
  }
  return status()
}

// A builder started by itself uses up the day's budget: false when it is spent.
export function takeAutoStart (cfg, now = Date.now()) {
  newDay(now)
  if (st.autoToday >= cfg.autoStartPerDay) return false
  st.autoToday++
  save('triage.json', st)
  return true
}
