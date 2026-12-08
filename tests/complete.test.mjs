// Complete: the user marks a task finished as it stands. Nothing is committed or posted; what was left is named,
// and new review comments on its PR still come back into the same task.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
setup({
  chats: [{ id: 'c1', title: 'PR task', repo: 'web-app', cwd: '.', kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now }],
  tasks: {
    tasks: [
      { id: 'k-1', kind: 'pr-comments', pr: 6085, prTitle: 'x', chatId: 'c1', branch: 'feature/FM-7688-x', status: 'ready', commentIds: [1], newComments: [], log: [], title: '#6085 x',
        result: { summary: 's', files: ['a.txt'], committed: 'cdc71ffdee', replies: [{ id: 'r1', commentId: 1, text: 'Fixed in {commit}' }] } },
      { id: 'k-2', kind: 'ticket', ticket: 'FM-2', status: 'running', commentIds: [], newComments: [], log: [], title: 'FM-2 y' },
      { id: 'k-3', kind: 'ticket', ticket: 'FM-3', status: 'offered', commentIds: [], newComments: [], log: [], title: 'FM-3 z' }
    ],
    tickets: []
  }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const task = id => tasks.status().tasks.find(t => t.id === id)

test('the typed command', () => {
  const P = s => tasks.parseCommand(s)?.join() ?? null
  assert.equal(P('mark it done'), 'complete')
  assert.equal(P('Mark this as complete.'), 'complete')
  assert.equal(P('complete the task'), 'complete')
  assert.equal(P('please mark the chat as finished'), 'complete')
  assert.equal(P('done'), null, 'a bare "done" goes to the builder')
  assert.equal(P('mark it done after fixing the test'), null)
})

test('a ready task with a reply waiting is completed, and the reply is named, not posted', () => {
  const line = tasks.complete('k-1')
  assert.match(line, /marked it complete .*1 reply draft\(s\) not posted/)
  const t = task('k-1')
  assert.equal(t.status, 'done')
  assert.ok(t.doneAt)
  assert.equal(t.result.replies[0].postedAt, undefined)
  assert.throws(() => tasks.complete('k-1'), /This task is done/)
})

test('a running or offered task cannot be completed', () => {
  assert.throws(() => tasks.complete('k-2'), /still working/)
  assert.throws(() => tasks.complete('k-3'), /This task is offered/)
})

test('new comments on a completed task\'s PR come back into the same task', () => {
  agent.hooks.emit('review_comments', { pr: 6085, prTitle: 'x', url: 'u', branch: 'feature/FM-7688-x', comments: [{ id: 2, author: 'Emmad', at: new Date().toISOString(), text: 'One more' }] })
  const t = task('k-1')
  assert.equal(t.status, 'queued')
  assert.equal(tasks.status().tasks.filter(x => x.pr === 6085).length, 1)
})
