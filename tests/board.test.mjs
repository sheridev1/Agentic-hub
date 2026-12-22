// The tickets dashboard: each ticket's stage from the team's Jira workflow, moved on by what its PRs show, and
// what waits for the user.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const board = await server('board.js')
const now = Date.parse('2026-12-11T12:00:00Z')
const ticket = (key, status, category = 'indeterminate', over = {}) => ({ key, summary: `${key} summary`, status, statusCategory: category, priority: 'Medium', labels: [], type: 'Bug', updated: '2026-12-10T10:00:00.000+0400', ...over })
const rowOf = (b, key) => b.rows.find(r => r.key === key)

test('the team\'s Jira statuses map to the workflow stages', () => {
  const cases = {
    Backlog: 'todo', 'To Do': 'todo', 'In Design': 'todo', 'In Progress': 'dev', 'Re-opened': 'dev', 'Code Review': 'review',
    'Preview Testing': 'testing', 'Ready for Dev Merge': 'merge', 'Develop Testing': 'shipping', 'Staging Testing': 'shipping',
    'Ready for UAT merge': 'shipping', 'Ready for Release': 'shipping', 'Blocked/On Hold': 'hold', 'Internal / Infra': 'hold'
  }
  for (const [status, stage] of Object.entries(cases)) assert.equal(board.jiraStage(status, status === 'Backlog' || status === 'To Do' ? 'new' : 'indeterminate'), stage, status)
  assert.equal(board.jiraStage('Released', 'done'), 'done')
  assert.equal(board.jiraStage('Something new', 'new'), 'todo')
  assert.equal(board.jiraStage('Something new', 'indeterminate'), 'dev')
})

test('an open PR moves a ticket Jira still calls in progress to in review; a merged one to on the way', () => {
  const b = board.build({
    now,
    tickets: [ticket('FM-1', 'In Progress'), ticket('FM-2', 'In Progress'), ticket('FM-3', 'Ready for Dev Merge'), ticket('FM-4', 'Blocked/On Hold')],
    prs: {
      101: { title: 'tenant=iwmp fix: fm-1 #time 1h x', url: 'u1', branch: 'bugfix/FM-1-x', reviews: { a: { name: 'Ann', state: 'approved' } } },
      103: { title: 'fix: fm-3 y', url: 'u3', branch: 'bugfix/FM-3-y', reviews: {} },
      104: { title: 'fix: fm-4 z', url: 'u4', branch: 'bugfix/FM-4-z', reviews: {} },
      110: { title: 'fix: fm-10 not ours', url: 'u10', branch: 'bugfix/FM-10-x', reviews: {} }
    },
    pipes: { 101: { state: 'SUCCESSFUL', preview: 'https://fm-1.preview', previewUp: true }, 103: { state: 'INPROGRESS' } },
    tasks: [{ id: 't2', kind: 'ticket', ticketKey: 'FM-2', status: 'done', pr: 102, prUrl: 'u2', prState: 'MERGED', createdAt: 1 }]
  })
  assert.equal(rowOf(b, 'FM-1').stage, 'review')
  assert.deepEqual(rowOf(b, 'FM-1').prs.map(p => [p.id, p.approvals, p.pipeline, p.preview]), [[101, ['Ann'], 'SUCCESSFUL', 'https://fm-1.preview']])
  assert.equal(rowOf(b, 'FM-2').stage, 'shipping')
  assert.equal(rowOf(b, 'FM-3').stage, 'merge', 'already past review: the PR does not move it back')
  assert.equal(rowOf(b, 'FM-4').stage, 'hold', 'on hold stays on hold')
  assert.ok(!rowOf(b, 'FM-1').prs.some(p => p.id === 110), 'FM-10 is not FM-1')
})

test('what waits for the user: a builder\'s report or question, changes requested, a failed pipeline', () => {
  const b = board.build({
    now,
    tickets: [ticket('FM-1', 'Backlog', 'new'), ticket('FM-2', 'In Progress'), ticket('FM-3', 'Preview Testing'), ticket('FM-4', 'In Progress'), ticket('FM-5', 'Backlog', 'new')],
    prs: { 301: { title: 'fix: fm-3', branch: '', reviews: { x: { name: 'Bo', state: 'changes_requested' } } } },
    pipes: { 301: { state: 'FAILED' } },
    tasks: [
      { id: 'a', kind: 'ticket', ticketKey: 'FM-1', status: 'ready', gate: { ok: true }, createdAt: 2 },
      { id: 'b', kind: 'ticket', ticketKey: 'FM-2', status: 'question', createdAt: 2 },
      { id: 'c', kind: 'ticket', ticketKey: 'FM-4', status: 'running', working: true, phaseLabel: 'Reading', chatId: 'ch4', createdAt: 2 },
      { id: 'd', kind: 'ticket', ticketKey: 'FM-5', status: 'queued', createdAt: 2 }
    ]
  })
  assert.deepEqual(rowOf(b, 'FM-1').needs, ['Ready to check and ship'])
  assert.deepEqual(rowOf(b, 'FM-2').needs, ['The builder has a question'])
  assert.deepEqual(rowOf(b, 'FM-3').needs, ['PR #301: changes requested by Bo', 'PR #301: pipeline failed'])
  assert.deepEqual(rowOf(b, 'FM-4').needs, [], 'a builder at work needs nothing yet')
  assert.equal(rowOf(b, 'FM-4').task.phase, 'Reading')
  assert.equal(rowOf(b, 'FM-5').stage, 'dev', 'queued for a builder: no longer just to do')
  assert.equal(b.needsYou, 3)
  // in each stage, what waits for the user comes first
  assert.deepEqual(b.rows.filter(r => r.stage === 'dev').map(r => r.key), ['FM-2', 'FM-4', 'FM-5'])
})

test('done tickets older than the window are left out; counts per stage add up', () => {
  const b = board.build({
    now,
    tickets: [ticket('FM-1', 'In Progress')],
    done: [ticket('FM-8', 'Released', 'done', { updated: '2026-12-09T10:00:00.000+0400' }), ticket('FM-9', 'Released', 'done', { updated: '2026-11-01T10:00:00.000+0400' })],
    prs: {},
    pipes: {}
  })
  assert.deepEqual(b.rows.map(r => r.key), ['FM-1', 'FM-8'])
  assert.equal(b.stages.find(s => s.id === 'done').count, 1)
  assert.equal(b.stages.reduce((n, s) => n + s.count, 0), b.rows.length)
})
