// Stop builders keeps everything from starting until Resume; Stop on one task holds that task, whatever comes in.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const chat = id => ({ id, title: id, repo: 'web-app', cwd: '/nowhere', worktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now })
const task = (id, over) => ({ id, kind: 'pr-comments', title: id, commentIds: [], newComments: [], log: [], createdAt: now, queuedAt: now, ...over })
setup({
  config: { tasks: { slots: 2, minFreeGb: 0 } }, // free builders: only the stop keeps the queue from starting
  chats: [chat('c1'), chat('c2'), chat('c3')],
  tasks: { paused: { at: now }, tasks: [
    task('k-1', { chatId: 'c1', status: 'running', pr: 1 }), task('k-2', { chatId: 'c2', status: 'running', pr: 2 }),
    task('k-3', { chatId: 'c3', status: 'queued', pr: 3 }), task('q-1', { kind: 'ask', status: 'ready', ask: { text: 'hi', from: 'A', space: 's' }, result: { reply: 'hello' } }), task('q-2', { kind: 'ask', status: 'running', ask: { text: 'yo', from: 'B', space: 's' } }),
    task('k-5', { status: 'ready' }), task('k-4', { status: 'queued', kind: 'ticket', ticket: 'FM-1', followUp: 'the brief' })
  ], tickets: [] }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const get = id => tasks.status().tasks.find(t => t.id === id)
const end = (chatId, over) => agent.hooks.emit('turn_end', { chatId, ok: false, text: '', stopped: true, ...over })
const comment = (pr, id) => agent.hooks.emit('review_comments', { pr, prTitle: 't', url: 'u', branch: 'b', comments: [{ id, author: 'R', text: 'fix this' }] })

test('Stop builders: a running task goes back to the queue and nothing starts, new comments included', () => {
  tasks.stopAll()
  end('c1')
  assert.equal(get('k-1').status, 'queued')
  assert.match(get('k-1').followUp, /carry on/)
  comment(9, 900)
  const all = tasks.status()
  assert.ok(all.paused)
  assert.equal(all.tasks.filter(t => t.pr === 9)[0].status, 'queued')
  assert.ok(all.tasks.filter(t => t.status === 'queued').every(t => /Resume/.test(t.note)))
})

test('Stop on one running task holds it: later comments wait and do not start it', () => {
  tasks.stopTask('k-2')
  end('c2')
  assert.deepEqual([get('k-2').status, get('k-2').held], ['question', true])
  comment(2, 200)
  assert.equal(get('k-2').status, 'question')
  assert.equal(get('k-2').waitingComments, 1)
})

test('a queued task can be stopped, and starting it again keeps its brief', () => {
  assert.equal(tasks.stopTask('k-4').held, true)
  assert.throws(() => tasks.stopTask('k-4'), /Nothing is running/)
  const t = tasks.start('k-4')
  assert.deepEqual([t.status, t.held, t.followUp], ['queued', false, 'the brief'])
})

test('a stopped task the user talks to again is no longer on hold', () => {
  end('c2', { ok: true, stopped: false })
  assert.equal(get('k-2').held, false)
})

test('Clear all closes answered messages without sending, and leaves running ones and code work', () => {
  assert.deepEqual(tasks.clearReplies(['q-1', 'q-2', 'k-5', 'nope']), { cleared: 1, left: 3 })
  assert.deepEqual([get('q-1').status, get('q-1').ask.replySentAt], ['done', undefined])
  assert.deepEqual([get('q-2').status, get('k-5').status], ['running', 'ready'])
})
