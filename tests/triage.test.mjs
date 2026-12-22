// Triage of unassigned bugs (server/triage.js): found by plain code, read by the answer agent, and a new one it calls
// small and clear gets a builder by itself, within a daily budget. The tickets stay unassigned and untouched in Jira,
// and the work stays behind the user's own.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const t0 = Date.now()
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'ask', status: 'idle', started: true, createdAt: t0, updatedAt: t0, ...extra })
const triageAsk = (id, chatId, key, over = {}) => ({
  id, kind: 'ask', chatId, status: 'running', title: `Triage ${key}: x`, log: [], newComments: [], commentIds: [], planOrder: 900,
  ask: { text: `${key} x`, from: 'Triage', url: `https://x/browse/${key}`, message: `triage:${key}`, jira: { key, summary: 'x', status: 'Backlog', type: 'Bug', priority: 'High', assignee: '', yours: false }, triage: { isNew: true, reporter: 'Someone' } },
  ...over
})
setup({
  chats: [chat('c-t1'), chat('c-t2'), chat('c-t3')],
  tasks: { tasks: [triageAsk('k-t1', 'c-t1', 'FM-901'), triageAsk('k-t2', 'c-t2', 'FM-902'), triageAsk('k-t3', 'c-t3', 'FM-903', { ask: { ...triageAsk('', '', 'FM-903').ask, triage: { isNew: false } } })], tickets: [] },
  config: { tasks: { triage: { autoStartPerDay: 1, backlogPerDay: 1 } } }
})

// a fake Jira: the search's bugs, and the issue a builder starts on; every call is recorded
const calls = []
let bugs = []
globalThis.fetch = async url => {
  const u = new URL(url)
  calls.push(u.pathname)
  if (u.pathname.endsWith('/search/jql')) return Response.json({ issues: bugs })
  const m = u.pathname.match(/\/issue\/([^/]+)$/)
  if (m) return Response.json({ key: m[1], fields: { summary: 'x', issuetype: { name: 'Bug' }, priority: { name: 'High' }, labels: [], status: { name: 'Backlog' } } })
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })
const triage = await server('triage.js')
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const get = id => tasks.status().tasks.find(t => t.id === id)
const bug = (key, created, priority = 'Medium') => ({ key, fields: { summary: `${key} bug`, status: { name: 'Backlog' }, priority: { name: priority }, issuetype: { name: 'Bug' }, created: new Date(created).toISOString(), labels: [], reporter: { displayName: 'QA' } } })

test('the search: unassigned bugs of the project, open, not migration or architecture work', () => {
  assert.equal(triage.jqlFor(triage.DEFAULTS), 'project = FM AND assignee is EMPTY AND issuetype in ("Bug") AND statusCategory != Done AND status in ("Backlog", "To Do", "Dev Ready") AND (labels is EMPTY OR labels not in ("RMS-Migration", "Legacy-Source-PHP", "ready-for-architect", "External-Dep")) ORDER BY priority DESC, created DESC')
})

test('new bugs are all triaged; the older backlog a few a day; each bug once', async () => {
  const start = Date.now() - 3600e3
  const picked = triage.pick([bug('FM-1', start + 60e3), bug('FM-2', start - 864e5), bug('FM-3', start - 2 * 864e5), bug('FM-4', start + 120e3)], { seen: new Set(['FM-4']), startedAt: start, backlogLeft: 1 })
  assert.deepEqual(picked.map(p => [p.issue.key, p.isNew]), [['FM-1', true], ['FM-2', false]])

  const T = Date.now()
  bugs = []
  await triage.check({ cfg: { ...triage.DEFAULTS, backlogPerDay: 1 }, onBug: tasks.fromTriage, now: T }) // the first check: triage starts now
  bugs = [bug('FM-10', T + 60e3, 'High'), bug('FM-11', T - 864e5), bug('FM-12', T - 2 * 864e5)]
  const made = []
  await triage.check({ cfg: { ...triage.DEFAULTS, backlogPerDay: 1 }, onBug: b => made.push(tasks.fromTriage(b)), now: T + 5 * 60e3 })
  assert.deepEqual(made.map(t => t.ask.jira.key), ['FM-10', 'FM-11'], 'the new bug, and one from the backlog')
  const t = made[0]
  assert.equal(t.kind, 'ask')
  assert.equal(t.planOrder, 900, 'behind the user\'s own work')
  assert.equal(t.title, 'Triage FM-10: FM-10 bug')
  assert.equal(t.ask.triage.isNew, true)
  assert.equal(made[1].ask.triage.isNew, false)
  assert.match(t.log[0].text, /Picked up to triage: an unassigned Bug, new, High priority/)
  made.length = 0
  await triage.check({ cfg: { ...triage.DEFAULTS, backlogPerDay: 1 }, onBug: b => made.push(tasks.fromTriage(b)), now: T + 15 * 60e3 })
  assert.deepEqual(made, [], 'seen ones are not picked again, and today\'s backlog quota is used')
  assert.equal(tasks.fromTriage(triage.toBug(bug('FM-10', T), true)), null, 'a bug that already has a task is skipped')
})

test('the answer for a triaged bug must say how big the fix is and whether it is clear', async () => {
  const r = await tasks.onAnswer(agent.getChat('c-t1'), { asks: 'issue', request: 'the list repeats workers', answer: 'x', confidence: 'high', needsBuilder: true, builderWhy: 'a fix', builderMode: 'build' })
  assert.ok(r.isError && /size .*clear/.test(r.content[0].text))
})

test('a new, small, clear bug gets a builder by itself, within the day\'s budget; the ticket stays unassigned', async () => {
  const yes = { asks: 'issue', size: 'small', clear: true, needsBuilder: true, confidence: 'high' }
  const t = { ask: { triage: { isNew: true } } }
  assert.equal(tasks.autoStartable(t, yes), true)
  assert.equal(tasks.autoStartable({ ask: { triage: { isNew: false } } }, yes), false, 'not an older backlog bug')
  for (const no of [{ size: 'medium' }, { clear: false }, { asks: 'feature' }, { confidence: 'low' }, { needsBuilder: false }]) assert.equal(tasks.autoStartable(t, { ...yes, ...no }), false, JSON.stringify(no))

  const answer = { asks: 'issue', request: 'the list repeats workers', answer: 'paging restarts at 0 (WorkerList.vue:88)', confidence: 'high', needsBuilder: true, builderWhy: 'a one-line fix', builderMode: 'build', size: 'small', clear: true }
  assert.ok(!(await tasks.onAnswer(agent.getChat('c-t1'), answer)).isError)
  agent.hooks.emit('turn_end', { chatId: 'c-t1', ok: true, text: '', stopped: false })
  await new Promise(r => setTimeout(r, 50))
  const builder = tasks.status().tasks.find(x => x.kind === 'ticket' && x.ticket === 'FM-901')
  assert.ok(builder, 'a builder task was made')
  assert.equal(builder.unassigned, true)
  assert.equal(builder.planOrder, 900)
  assert.match(builder.log.at(-1).text, /From triage: a small, clear new bug, started by itself/)
  assert.match(builder.brief, /stays unassigned, so do not move it, log time on it or comment on it/)
  assert.equal(get('k-t1').builderTaskId, builder.id)

  // the day's budget (1) is used: the next small, clear bug waits for the user's tap
  assert.ok(!(await tasks.onAnswer(agent.getChat('c-t2'), answer)).isError)
  agent.hooks.emit('turn_end', { chatId: 'c-t2', ok: true, text: '', stopped: false })
  await new Promise(r => setTimeout(r, 50))
  assert.equal(get('k-t2').builderTaskId, undefined)
  assert.match(get('k-t2').log.at(-1).text, /builders started by themselves are used up: tap Start builder/)

  // an unassigned ticket's task never moves in Jira
  const before = calls.length
  assert.equal(await tasks.autoMove({ ...builder, pr: 1 }), null)
  assert.equal(calls.length, before, 'no Jira call at all')
})
