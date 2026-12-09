// "OK to merge" (or Approve) completes the PR's task with no builder run and no reply; a later comment that asks for
// something opens it again in the same chat.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const chat = id => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now })
const prTask = (id, pr, over = {}) => ({ id, kind: 'pr-comments', pr, chatId: `c-${id}`, branch: `feature/FM-${pr}-x`, title: `#${pr} x`, status: 'ready', commentIds: [1], newComments: [], log: [], result: { status: 'ready', summary: 's', points: [], files: ['a.js'], committed: 'abc1234', replies: [{ id: 'r1', text: 'ok', postedAt: 1 }] }, ...over })
setup({
  chats: ['c-k-ok', 'c-k-dirty', 'c-k-run', 'c-k-drafts'].map(chat),
  tasks: {
    tasks: [
      prTask('k-ok', 7001),
      prTask('k-dirty', 7002, { result: { status: 'ready', summary: 's', points: [], files: ['a.js'], replies: [] } }),
      prTask('k-run', 7003, { status: 'running' }),
      prTask('k-drafts', 7004, { result: { status: 'ready', summary: 's', points: [], files: [], replies: [{ id: 'r1', text: 'Fixed in {commit}' }] } })
    ],
    tickets: []
  }
})
const { commentIntent } = await server('prwatch.js')
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const get = id => tasks.status().tasks.find(t => t.id === id)

test('what a reviewer\'s comment means', () => {
  for (const s of ['OK to merge', 'ok to merge.', 'Okay for merge, thanks', 'Good to merge 👍', 'This can be merged', 'good to go', 'OK to merge after the pipeline passes']) assert.equal(commentIntent(s), 'merge', s)
  assert.equal(commentIntent('LGTM'), 'merge', 'top-level LGTM')
  assert.equal(commentIntent('Approved'), 'merge')
  assert.equal(commentIntent('Looks good to me'), 'merge')
  assert.equal(commentIntent('looks good', { reply: true }), 'ack', 'on one thread it only settles that point')
  assert.equal(commentIntent('LGTM', { inline: true }), 'ack')
  for (const s of ['ok', 'Thanks!', 'noted', 'ok thanks bro', 'done']) assert.equal(commentIntent(s), 'ack', s)
  for (const s of ['LGTM, but rename x', 'OK to merge once you fix the test', 'Ok to merge?', 'Looks good, should we add a test?', 'Tab total looks wrong', 'Why is this here']) assert.equal(commentIntent(s), 'work', s)
})

test('OK to merge completes a finished task, with no reply needed', () => {
  agent.hooks.emit('pr_approved', { pr: 7001, by: ['Emmad Ahmad'], how: 'comment' })
  const t = get('k-ok')
  assert.equal(t.status, 'done')
  assert.equal(t.completedBy, 'approval')
  assert.match(t.log.at(-1).text, /Emmad Ahmad said PR #7001 is OK to merge: completed/)
})

test('it stays open while changes are uncommitted or a builder is on it', () => {
  agent.hooks.emit('pr_approved', { pr: 7002, by: ['Emmad Ahmad'], how: 'approve' })
  assert.equal(get('k-dirty').status, 'ready')
  assert.match(get('k-dirty').log.at(-1).text, /approved PR #7002, but 1 changed file\(s\) are not committed/)
  agent.hooks.emit('pr_approved', { pr: 7003, by: ['Usama'], how: 'comment' })
  assert.equal(get('k-run').status, 'running')
  assert.match(get('k-run').log.at(-1).text, /still on it/)
})

test('reply drafts left unposted do not hold it open; they are named', () => {
  agent.hooks.emit('pr_approved', { pr: 7004, by: ['Emmad Ahmad'], how: 'comment' })
  const t = get('k-drafts')
  assert.equal(t.status, 'done')
  assert.match(t.log.at(-1).text, /leaving 1 reply draft\(s\) unposted/)
})

test('a later comment that asks for something opens it again in the same chat', () => {
  agent.hooks.emit('review_comments', { pr: 7001, prTitle: 'x', url: 'https://bb/7001', branch: 'feature/FM-7001-x', comments: [{ id: 2, author: 'Usama', text: 'The export misses the new column', url: 'https://x/2' }] })
  const t = get('k-ok')
  assert.equal(t.status, 'queued')
  assert.equal(t.chatId, 'c-k-ok', 'same chat')
  assert.equal(t.okToMerge, undefined)
  assert.match(t.log.at(-1).text, /1 new comment\(s\) from Usama: opened again/)
})
