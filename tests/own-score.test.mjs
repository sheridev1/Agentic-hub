// The score covers the builder's own work: up to the user's first message in its chat (or the end of the turn they
// wrote in). What came after follows the user's lead, so it is shown, not scored (scorecard.js withOwn, tasks.js
// youWrote, and the one-time backfill from a chat's history).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const M = 60e3
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now, ...extra })
const reported = { at: now - 30 * M, text: 'Report: question · 2 point(s), 1 fixed or done, 1 your call · QA passed' }
const { data } = setup({
  chats: [chat('c-idle', { costUsd: 12.5 }), chat('c-busy', { status: 'running', costUsd: 3 })],
  tasks: {
    tasks: [
      { id: 'k-idle', kind: 'ticket', ticket: 'FM-1', chatId: 'c-idle', status: 'question', firstStartedAt: now - 60 * M, reviewRounds: 2, qaRuns: 1, qaLast: 'passed', result: { status: 'question', files: ['a.js'], points: [] }, log: [reported], newComments: [], commentIds: [] },
      { id: 'k-busy', kind: 'ticket', ticket: 'FM-2', chatId: 'c-busy', status: 'running', firstStartedAt: now - 10 * M, log: [], newComments: [], commentIds: [] }
    ],
    tickets: []
  }
})
const sc = await server('scorecard.js')
const tasks = await server('tasks.js')
const saved = id => JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8')).tasks.find(t => t.id === id)

test('the user\'s first message cuts the score where the builder stood; later ones only count', () => {
  tasks.youWrote('c-idle')
  let t = saved('k-idle')
  assert.equal(t.youMessages, 1)
  assert.deepEqual({ ...t.you, at: undefined }, { at: undefined, cost: 12.5, reviewRounds: 2, qaRuns: 1, qa: 'passed', changedCode: true })
  assert.match(t.log.at(-1).text, /^You wrote in the chat/)
  const at = t.you.at
  tasks.youWrote('c-idle')
  t = saved('k-idle')
  assert.equal(t.youMessages, 2)
  assert.equal(t.you.at, at, 'the cut stays at the first message')
})

test('a message while the builder works, or before its first report, cuts at the end of that turn', () => {
  tasks.youWrote('c-busy')
  const t = saved('k-busy')
  assert.ok(t.youEarly && !t.you)
  tasks.youWrote('no-such-chat') // not a task's chat: nothing happens
})

test('the score reads the builder\'s part; commits and what reviewers said after the push count whole', () => {
  const t = {
    kind: 'ticket', firstStartedAt: 1, reviewRounds: 6, qaRuns: 3, qaLast: 'passed', youMessages: 10,
    you: { at: 100, cost: 15, reviewRounds: 3, qaRuns: 1, qa: 'passed', changedCode: true, estimated: true },
    result: { files: ['a.js'], qa: { status: 'passed' } },
    log: [
      { at: 50, text: 'Taking long: code-review has run 3 times' }, { at: 60, text: 'Report: question · QA passed' },
      { at: 200, text: 'Report: question · QA passed' }, { at: 300, text: 'Report: question · QA not-run' }, { at: 400, text: 'Report: ready · QA passed' }
    ]
  }
  const m = sc.taskMetrics(t, { cost: 43 })
  assert.deepEqual({ asked: m.own.asked, reports: m.own.reports, cost: m.own.cost, rounds: m.own.reviewRounds, qa: m.own.qa }, { asked: 1, reports: 1, cost: 15, rounds: 3, qa: { status: 'passed', runs: 1 } })
  assert.deepEqual(m.after, { messages: 10, reports: 3, reviewRounds: 3, qaRuns: 2, cost: 28 })
  const s = sc.scoreOf(m, { cost: 5 })
  const got = Object.fromEntries(s.parts.map(p => [p.key, p.got]))
  assert.deepEqual(got, { qa: 20, rounds: 0, autonomy: 8, cost: 0, pace: 0 })
  assert.equal(s.score, 47)
  assert.equal(s.scoredTo.at, 100)
  assert.equal(s.scoredTo.reviewRounds, 3)
  assert.match(s.parts.find(p => p.key === 'cost').why, /estimated/)
  // the same task with no message from the user is scored whole
  const whole = sc.scoreOf(sc.taskMetrics({ ...t, you: undefined }, { cost: 43 }), { cost: 5 })
  assert.equal(whole.score, 33)
  assert.equal(whole.scoredTo, null)
})

test('only what the user typed counts as theirs: Agent Hub\'s prompts, notes and summaries are left out', () => {
  for (const s of ['Ticket FM-8644 "V5 || APL" (https://x)', 'Carry on with the task, then call report_result.', 'Try again: carry on', 'The user tapped Start fixing.',
    'Agent Hub restarted while you were working', 'You ended without calling report_result.', 'New review comments on PR #1', 'Work on the user\'s open PR #2',
    'Another Claude session sent a message: <agent-message>', '[Request interrupted by user for tool use]', '<task-notification>\n<task-id>x</task-id>',
    '[Agent Hub, not the user] Since your last turn: a note.\n\nCarry on with the task.', '<agent-hub-summary>\n[Agent Hub, not the user]\nold\n</agent-hub-summary>\n\nCarry on with the task.', '']) {
    assert.equal(tasks.typedByUser(s), false, s)
  }
  for (const s of ['can i test it with dev db?', '[Agent Hub, not the user] Since your last turn: a note.\n\nwhy are points still open?', '<agent-hub-summary>\nx\n</agent-hub-summary>\n\ndoes it work on staging?']) {
    assert.equal(tasks.typedByUser(s), true, s)
  }
})

test('older tasks: the cut found from the chat\'s history, rounds by the card\'s phases, the cost shared by token use', () => {
  const log = [{ at: 1000, text: 'Report: question · QA passed' }, { at: 5000, text: 'Report: question · QA not-run' }]
  const audit = [
    { ts: 100, tool: 'Edit', input: '{"file_path":"a.js"}' }, { ts: 200, tool: 'Skill', input: '{"skill":"code-review","args":"medium"}' },
    { ts: 300, tool: 'Skill', input: '{"skill":"code-review"}' }, // the same round: no code change in between
    { ts: 400, tool: 'Edit', input: '{"file_path":"a.js"}' }, { ts: 500, tool: 'Skill', input: '{"skill":"code-review"}' },
    { ts: 600, tool: 'Agent', input: '{"description":"QA it","prompt":"…cut off by the audit log' },
    { ts: 3000, tool: 'Edit', input: '{}' }, { ts: 3100, tool: 'Skill', input: '{"skill":"code-review"}' }
  ]
  const usage = [{ at: 100, w: 30 }, { at: 900, w: 30 }, { at: 3000, w: 40 }]
  const r = tasks.youFromHistory({ log, messages: [{ at: 2000, text: 'hi' }, { at: 2500, text: 'and this' }], audit, usage, qaStarts: [650, 3200], cost: 20 })
  assert.deepEqual(r, { you: { at: 2000, cost: 12, reviewRounds: 2, qaRuns: 1, qa: 'passed', changedCode: true, estimated: true }, messages: 2 })
  // wrote before the first report: cut at that report
  assert.equal(tasks.youFromHistory({ log, messages: [{ at: 500 }], audit, usage, cost: 20 }).you.at, 1000)
  // wrote before any report and none since: the next report cuts it
  assert.deepEqual(tasks.youFromHistory({ log: [], messages: [{ at: 500 }], audit, usage, cost: 20 }), { youEarly: 500, messages: 1 })
  assert.equal(tasks.youFromHistory({ log, messages: [], audit, usage, cost: 20 }), null)
})
