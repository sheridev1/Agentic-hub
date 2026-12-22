// The commit gate (code-review and QA after the last code change), the builder's report, and the browser lock.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-gate-'))
const wt = path.join(tmp, 'wt')
git(tmp, 'init', '-q', '-b', 'develop', wt)
git(wt, 'config', 'user.email', 'test@example.com'); git(wt, 'config', 'user.name', 'test')
fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n')
git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'init')
fs.writeFileSync(path.join(wt, 'a.txt'), 'one\ntwo\n')

setup({
  chats: [{ id: 'c1', title: 'PR task', repo: 'web-app', cwd: wt, worktree: true, kind: 'task', status: 'idle', started: true, createdAt: Date.now(), updatedAt: Date.now(), codeChangedAt: 1000, reviewedAt: 0, lessonsAt: 0, qaAt: 0 }],
  tasks: { tasks: [{ id: 'k-1', kind: 'pr-comments', pr: 6085, prTitle: 'x', chatId: 'c1', worktree: wt, branch: 'feature/FM-1-new', status: 'running', runKind: 'comments', commentIds: [1], newComments: [], log: [], title: '#6085 x' }], tickets: [] }
})
// one review lesson, for counting the repeats a review catches
const lessonsFile = path.join(process.env.AGENT_HUB_DATA, 'brain', 'lessons.json')
fs.writeFileSync(lessonsFile, JSON.stringify([{ id: 'les001', text: 'Save the selected id before an awaited load', for: ['builder', 'checker'], origin: 'review', hits: 2, caught: 0, at: 1, seenAt: 1 }]))
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const chat = agent.getChat('c1')
const report = over => tasks.onReport(chat, { status: 'ready', summary: 's', points: [{ commentId: 1, point: 'p', verdict: 'fixed', note: 'n' }], files: ['a.txt'], qa: { status: 'passed', summary: 'ok' }, review: { ran: true, summary: 'clean' }, replies: [{ commentId: 1, text: 'fixed in {commit}' }], commitMessage: 'tenant=fams fix: fm-1 #time 10m x', ...over })
const msg = r => r.content[0].text
const task = () => tasks.status().tasks.find(t => t.id === 'k-1')

test('a ready report needs code-review, then QA, then a passing QA and a commit message', async () => {
  let r = await report()
  assert.ok(r.isError && /code-review/.test(msg(r)))
  chat.reviewedAt = 2000
  r = await report()
  assert.ok(r.isError && /review lessons/.test(msg(r)), 'code-review alone is not enough: the lessons must be checked too')
  chat.lessonsAt = 2000
  r = await report()
  assert.ok(r.isError && /qa agent/.test(msg(r)))
  chat.qaAt = 3000
  r = await report({ qa: { status: 'failed', summary: 'x' } })
  assert.ok(r.isError && /QA failed/.test(msg(r)))
  r = await report({ files: ['nope.txt'] })
  assert.ok(r.isError && /Not changed/.test(msg(r)))
  r = await report({ commitMessage: '' })
  assert.ok(r.isError && /commitMessage/.test(msg(r)))
  r = await report({ status: 'blocked', qa: { status: 'failed', summary: 'still fails' }, commitMessage: '' })
  assert.ok(!r.isError, 'blocked with failing QA is accepted')
})

test('an accepted report turns Commit & push on, and points out leftover files', async () => {
  fs.writeFileSync(path.join(wt, 'shot.png'), 'x')
  const r = await report()
  assert.ok(!r.isError && /shot\.png/.test(msg(r)))
  const t = task()
  assert.ok(t.gate.ok)
  assert.equal(t.result.size.added, 1)
  assert.ok(t.result.unlisted.includes('shot.png'))
  agent.hooks.emit('turn_end', { chatId: 'c1', ok: true, text: 'done' })
  assert.equal(task().status, 'ready')
})

test('a repeat the review caught counts once for its lesson; unknown ids are left out', async () => {
  let r = await report({ review: { ran: true, summary: 'one repeat, fixed', lessons: ['[les001]', 'nope42'] } })
  assert.ok(!r.isError)
  assert.deepEqual(task().lessonCatches, ['les001'])
  assert.match(task().log.at(-1).text, /code-review caught a repeat of lesson les001/)
  r = await report({ review: { ran: true, summary: 'again', lessons: ['les001'] } })
  assert.deepEqual(task().lessonCatches, ['les001'], 'the same task does not count it twice')
  assert.equal(JSON.parse(fs.readFileSync(lessonsFile, 'utf8')).find(l => l.id === 'les001').caught, 1)
})

test('without a lessons check since the last change, the gate stays off (the user may force it)', () => {
  chat.lessonsAt = 500
  const t = task()
  assert.ok(!t.gate.ok && t.gate.force && /review lessons/.test(t.gate.why))
  chat.lessonsAt = 2000
})

test('a later code change turns it off; QA older than the change can be forced by the user', () => {
  chat.codeChangedAt = Date.now() + 1000
  let t = task()
  assert.ok(!t.gate.ok && /changed after/.test(t.gate.why) && !t.gate.force)
  chat.codeChangedAt = 1000
  chat.qaAt = 500
  t = task()
  assert.ok(!t.gate.ok && t.gate.force && /qa agent/.test(t.gate.why))
  chat.qaAt = 3000
})

test('turns without and with a report; new comments queue the next run in the same chat', async () => {
  agent.hooks.emit('turn_end', { chatId: 'c1', ok: true, text: 'just talking' })
  assert.equal(task().status, 'ready')
  await report({ status: 'question', question: 'Keep the old sort?' })
  agent.hooks.emit('turn_end', { chatId: 'c1', ok: true, text: '' })
  assert.equal(task().status, 'question')
  agent.hooks.emit('review_comments', { pr: 6085, prTitle: 'x', url: 'u', branch: 'feature/FM-1-new', comments: [{ id: 9, author: 'Hassan', text: 'Please also check the empty state', url: 'u9' }] })
  const t = task()
  assert.ok(t.status === 'queued' && t.waitingComments === 1 && t.chatId === 'c1')
})

test('the browser lock: one qa run at a time, released when the call ends or the session closes', async () => {
  const L = agent.browserLock
  await L.acquire('a', 't1')
  assert.equal(agent.browserStatus().chatId, 'a')
  let bGot = false
  const pb = L.acquire('b', 't2').then(() => { bGot = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(!bGot && agent.browserStatus().waiting.includes('b'))
  L.release({ toolUseId: 't1' })
  await pb
  assert.ok(bGot && agent.browserStatus().chatId === 'b')
  await L.acquire('b', 't3')
  let cGot = false
  const pc = L.acquire('c', 't4').then(() => { cGot = true })
  L.release({ toolUseId: 't4' }) // c's call ended while it waited
  await pc
  assert.ok(cGot && agent.browserStatus().chatId === 'b' && !agent.browserStatus().waiting.length)
  L.release({ chatId: 'b' })
  assert.equal(agent.browserStatus().chatId, null)
})
