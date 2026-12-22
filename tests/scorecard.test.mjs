// A task's scorecard (server/scorecard.js): counted from its record, the audit log and its PR's comments.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const sc = await server('scorecard.js')
const H = 36e5
const now = Date.parse('2026-12-11T12:00:00Z')

test('the audit log counts the agent\'s tool calls apart from the user\'s answers and Agent Hub\'s own actions', () => {
  const by = sc.countAudit([
    { chatId: 'a', tool: 'Bash' }, { chatId: 'a', tool: 'Bash' }, { chatId: 'a', tool: 'Read' },
    { chatId: 'a', tool: 'mcp__postgres_fams_prod__query', decision: 'read' },
    { chatId: 'a', tool: 'Bash', decision: 'ask-rule' }, { chatId: 'a', tool: 'Bash', decision: 'allow' },
    { chatId: 'a', tool: 'mcp__claude-in-chrome__computer', decision: 'blocked' },
    { chatId: 'a', tool: 'Write', decision: 'deny' },
    { chatId: 'a', tool: 'Commit & push (you)', decision: 'user-send' },
    { chatId: 'a', tool: 'Move Jira ticket (Agent Hub, automatic)', decision: 'auto' },
    { chatId: 'b', tool: 'Grep' }, { tool: 'no chat' }
  ])
  const a = by.get('a')
  assert.deepEqual({ ...a, top: undefined }, { calls: 6, blocked: 1, askedYou: 2, youSaidNo: 1, onYourBehalf: 1, auto: 1, top: undefined })
  assert.deepEqual(a.top[0], { name: 'Bash', n: 3 })
  assert.ok(a.top.some(x => x.name === 'query (postgres_fams_prod)'))
  assert.equal(by.get('b').calls, 1)
})

test('a task\'s numbers come from its own record; a commit made by hand is not the agent\'s', () => {
  const t = {
    kind: 'ticket', firstStartedAt: now - 3 * H, reviewRounds: 2, qaRuns: 1, restarts: 1,
    result: { files: ['a.js'], qa: { status: 'passed' } },
    commits: [{ at: now - 2 * H, outside: true }, { at: now - H }],
    gateOverrides: [{ why: 'QA failed' }],
    jiraMoves: [{ to: 'In Progress', auto: true }], worklogs: [{ timeSpent: '45m' }],
    log: [
      { at: now - 3 * H, text: 'Report: question · 2 point(s), 1 fixed or done, 1 your call' },
      { at: now - 2 * H, text: 'Report: ready · 2 point(s), 2 fixed or done · QA passed' },
      { at: now - 2 * H, text: '2 new comment(s) from Emmad Ahmad' },
      { at: now - 2 * H, text: 'Taking long: code-review has run 3 times' },
      { at: now - H, text: 'Paused by the usage limit' }
    ]
  }
  const m = sc.taskMetrics(t, { cost: 3.456 })
  assert.equal(m.cost, 3.46)
  assert.deepEqual([m.reports, m.asked, m.blocked, m.commentRounds, m.limitPauses, m.restarts], [2, 1, 0, 1, 1, 1])
  assert.deepEqual([m.commits, m.byHand, m.minutesToCommit], [1, 1, 120])
  assert.deepEqual(m.tookLong, ['code-review has run 3 times'])
  assert.deepEqual(m.pastGate, ['QA failed'])
  assert.deepEqual(m.jira, { moves: [{ to: 'In Progress', auto: true }], logged: ['45m'], comments: [] })
  assert.equal(m.tools.calls, 0)
})

test('typical is the median of the builder tasks active in the last 7 days', () => {
  const task = (over, ago = H) => ({ kind: 'ticket', firstStartedAt: now - ago - H, log: [{ at: now - ago, text: 'x' }], ...over })
  const tasks = [
    task({ id: 1, reviewRounds: 1, result: { files: ['a'], qa: { status: 'passed' } } }),
    task({ id: 2, reviewRounds: 3, result: { files: ['a'], qa: { status: 'failed' } }, log: [{ at: now - H, text: 'Report: question' }] }),
    task({ id: 3, result: { qa: { status: 'not-run' } } }),
    task({ id: 4, reviewRounds: 9, result: { files: ['a'] } }, 10 * 24 * H), // older than the window
    { id: 5, kind: 'ask', firstStartedAt: now - H, log: [{ at: now - H, text: 'x' }] }, // not a builder
    task({ id: 6, firstStartedAt: undefined }) // never started
  ]
  const cost = { 1: 2, 2: 4, 3: 9 }
  const ty = sc.typical(tasks, t => sc.taskMetrics(t, { cost: cost[t.id] }), now)
  assert.equal(ty.tasks, 3)
  assert.equal(ty.cost, 4)
  assert.equal(ty.reviewRounds, 2, 'only tasks that changed code')
  assert.deepEqual(ty.asked, { n: 1, of: 3 })
  assert.deepEqual(ty.qaPassed, { n: 1, of: 2 })
})

test('reviewers\' change requests: an "OK to merge" verdict approves; after the push counts only later asks', () => {
  const me = { uuid: 'me' }
  const c = (id, raw, at, over = {}) => ({ id, content: { raw }, created_on: new Date(at).toISOString(), user: { uuid: 'emmad', display_name: 'Emmad Ahmad' }, ...over })
  const comments = [
    c(1, '**Review at 765e121: OK once these are answered.** 1. events_list.js:200 should check the trip', now - 5 * H),
    c(2, '**Review at 7d91336: needs changes before merge.** Fixed: lookback. New: why is this here?', now - 4 * H),
    c(3, 'Could you rename this?', now - H, { inline: { path: 'a.js', to: 3 } }),
    c(4, '**Review at 2419678: OK to merge.** Since last review: Fixed: EAD skip. New: items should sort', now - H / 2),
    c(5, 'LGTM, but rename x', now - H / 2),
    c(6, 'mine: done, should I squash?', now - H, { user: { uuid: 'me' } }),
    c(7, 'Pipeline passed, please fix nothing', now - H, { user: { uuid: 'bot', type: 'app_user' } }),
    c(8, 'deleted fix this', now - H, { deleted: true })
  ]
  const r = sc.reviewOf(comments, me, now - 2 * H)
  assert.equal(r.comments, 5, 'not mine, not an app\'s, not deleted')
  assert.equal(r.asks, 4)
  assert.equal(r.asksAfterPush, 2, 'the inline rename and the "LGTM, but" came after the push')
  assert.deepEqual(r.okToMerge, ['Emmad Ahmad'])
  assert.equal(sc.reviewOf(comments, me, null).asksAfterPush, null, 'no push: nothing to count after')
  for (const ok of ['OK to merge', 'Review at abc: Approved.', 'LGTM', 'good to go 👍']) assert.ok(sc.approves(ok), ok)
  for (const no of ['OK once these are answered', 'OK to merge once the test passes', 'approved? not yet', 'Fine, but rename it']) assert.ok(!sc.approves(no), no)
})

// a finished task's metrics, as taskMetrics gives them; over: what differs
const metrics = over => ({ reports: 1, asked: 0, changedCode: true, reviewRounds: 1, qa: { status: 'passed', runs: 1 }, tookLong: [], pastGate: [], commits: 1, cost: 4, reviewAfterPush: 0, ...over })
const points = r => Object.fromEntries(r.parts.map(x => [x.key, x.got]))

test('the score: full marks for clean work; the reviewers count most', () => {
  const ty = { cost: 4 }
  const best = sc.scoreOf(metrics(), ty)
  assert.equal(best.score, 100)
  assert.equal(best.grade, 'Great')
  assert.deepEqual(best.parts.map(x => x.max), [30, 20, 10, 10, 15, 10, 5])
  const worse = sc.scoreOf(metrics({ reviewAfterPush: 2, qa: { status: 'failed' }, reviewRounds: 3, pastGate: ['QA failed'], asked: 2, cost: 12, tookLong: ['x'] }), ty)
  assert.equal(worse.score, 0)
  assert.equal(worse.grade, 'Poor')
  const mid = sc.scoreOf(metrics({ reviewAfterPush: 1, asked: 1, cost: 6 }), ty)
  assert.deepEqual(points(mid), { review: 15, qa: 20, rounds: 10, gate: 10, autonomy: 8, cost: 5, pace: 5 })
  assert.equal(mid.score, 73)
  assert.equal(mid.grade, 'Good')
  assert.equal(sc.scoreOf(metrics(), ty, { afterPush: 1 }).parts[0].got, 15, 'Bitbucket\'s count wins when it is known')
})

test('a part that does not apply is left out and the rest scaled; no report, no score', () => {
  const ty = { cost: 4 }
  const noPush = sc.scoreOf(metrics({ commits: 0, reviewAfterPush: null }), ty)
  assert.deepEqual(noPush.parts.map(x => x.key), ['qa', 'rounds', 'autonomy', 'cost', 'pace'])
  assert.equal(noPush.score, 100)
  const noCode = sc.scoreOf(metrics({ changedCode: false, commits: 0, reviewAfterPush: null, asked: 1 }), ty)
  assert.deepEqual(noCode.parts.map(x => x.key), ['autonomy', 'cost', 'pace'])
  assert.equal(noCode.score, Math.round((8 + 10 + 5) / 30 * 100))
  assert.equal(sc.scoreOf(metrics({ reports: 0 }), ty), null)
})

test('the weekly average: scored tasks of the last 7 days, next to the 7 before', () => {
  const now = Date.parse('2026-12-13T12:00:00Z')
  const task = (id, daysAgo, over = {}) => ({ id, kind: 'ticket', firstStartedAt: now - daysAgo * 864e5 - 36e5, result: { status: 'ready' }, log: [{ at: now - daysAgo * 864e5, text: 'Report: ready' }], ...over })
  const tasks = [task('a', 1), task('b', 2), task('c', 9), task('d', 3, { result: undefined }), task('e', 20)]
  const asked = { a: 0, b: 2, c: 1 }
  const w = sc.weekly(tasks, t => metrics({ asked: asked[t.id] ?? 0, commits: 0, reviewAfterPush: null }), { cost: 4 }, now)
  // a: 100; b: (0 + 20 + 10 + 10 + 5) / 60 = 75; c: (8 + 45) / 60 = 88
  assert.deepEqual(w.now, { avg: Math.round((100 + 75) / 2), n: 2 })
  assert.deepEqual(w.before, { avg: 88, n: 1 })
})
