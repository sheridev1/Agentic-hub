// The live phase on the card, the cost warning, events for the Brain, merges, and the approved plan's order.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const { data } = setup({
  chats: [{ id: 'c9', title: 'task chat', repo: 'web-app', cwd: '.', worktree: true, kind: 'task', status: 'idle', started: true, createdAt: Date.now(), updatedAt: Date.now(), costUsd: 25 }],
  tasks: {
    tasks: [{ id: 'k-9', kind: 'pr-comments', pr: 7001, prTitle: 'x', chatId: 'c9', worktree: '.', branch: 'feature/FM-9-x', status: 'running', round: 1, commentIds: [1], newComments: [], log: [], title: '#7001 x', startedAt: Date.now() }],
    tickets: [{ key: 'FM-100', summary: 'Plan me', priority: 'Low', labels: [], type: 'Bug', status: 'To Do' }, { key: 'FM-200', summary: 'Plan me too', priority: 'Highest', labels: [], type: 'Story', status: 'To Do' }]
  }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
agent.getChat('c9').status = 'running' // loading resets a running chat to idle
const task = id => tasks.status().tasks.find(t => t.id === id)
const events = []
agent.hooks.on('task_event', e => events.push(e))
const tool = (name, input = {}, sub = false) => agent.hooks.emit('tool', { chatId: 'c9', tool: name, input, sub })

test('the phase follows the builder, and code-review and QA hold until they end', () => {
  tool('Read', { file_path: 'a' })
  assert.equal(task('k-9').phase, 'Reading')
  tool('Skill', { skill: 'code-review' })
  tool('Read')
  tool('Agent', { subagent_type: 'general-purpose' })
  assert.equal(task('k-9').phase, 'code-review')
  tool('Edit')
  tool('Skill', { skill: 'code-review' })
  assert.equal(task('k-9').phaseLabel, 'code-review, round 2')
  tool('Agent', { subagent_type: 'qa' })
  tool('mcp__playwright__browser_click', {}, true)
  assert.equal(task('k-9').phase, 'QA')
  agent.hooks.emit('tool_done', { chatId: 'c9', tool: 'Agent', sub: false })
  assert.equal(task('k-9').phase, 'Working')
  assert.equal(task('k-9').costUsd, 25)
})

test('a builder that ends twice without a report has a question; the Brain hears it; the cost warning goes out once', () => {
  agent.hooks.emit('turn_end', { chatId: 'c9', ok: true, text: 'Which sort order?' })
  agent.hooks.emit('turn_end', { chatId: 'c9', ok: true, text: 'Which sort order?' })
  assert.equal(task('k-9').status, 'question')
  assert.ok(events.some(e => /is question/.test(e.text)))
  assert.ok(task('k-9').costNotified)
})

test('a merged PR marks its task done', () => {
  agent.hooks.emit('pr_closed', { pr: 7001, state: 'MERGED', by: 'Hassan' })
  assert.equal(task('k-9').status, 'done')
  assert.equal(task('k-9').prState, 'MERGED')
})

test('the approved plan queues in its order, behind review comments', () => {
  const a = tasks.fromPlan({ ticket: 'FM-100', order: 2, brief: 'Low risk; check the list page first.' })
  const b = tasks.fromPlan({ ticket: 'FM-200', order: 1, brief: 'Clear ticket.' })
  assert.ok(a.planOrder === 2 && b.planOrder === 1 && a.brief.startsWith('Low risk'))
  assert.equal(tasks.fromPlan({ ticket: 'fm-100', order: 3 }).id, a.id, 'the same ticket again reuses its task')
  agent.hooks.emit('review_comments', { pr: 7002, prTitle: 'y', url: 'u', branch: 'feature/FM-300-y', comments: [{ id: 5, author: 'A', text: 'please rename this variable', url: 'u5' }] })
  const s = tasks.status()
  const name = id => { const t = s.tasks.find(x => x.id === id); return t.ticket || `#${t.pr}` }
  assert.deepEqual(s.queue.map(name), ['#7002', 'FM-200', 'FM-100'])
  assert.ok(data) // the test data folder, not yours
})
