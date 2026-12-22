// The answer agent: a question from Google Chat (or typed by the user) answered read-only before any builder; its
// reply goes out only on the user's tap, and Start builder hands what it found to a ticket task.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'ask', status: 'idle', started: true, createdAt: now, updatedAt: now, ...extra })
const askTask = (id, chatId, over = {}) => ({ id, kind: 'ask', chatId, status: 'running', title: `Usama: ${id}`, log: [], newComments: [], commentIds: [], ask: { text: 'Why does vehicle 12 show no trips today?', from: 'Usama', space: 'spaces/AAA', message: `spaces/AAA/messages/${id}`, thread: 'spaces/AAA/threads/T1', dm: false, spaceName: 'Dev team' }, ...over })
setup({
  chats: [chat('c-ans'), chat('c-max'), chat('c-prose')],
  tasks: {
    tasks: [
      askTask('k-ans', 'c-ans'),
      askTask('k-max', 'c-max'),
      askTask('k-prose', 'c-prose', { reminded: true }),
      askTask('k-noreply', null, { status: 'ready', result: { answer: 'a', confidence: 'high', needsBuilder: false } }),
      askTask('k-mine', null, { status: 'ready', ask: { text: 'q', from: 'You' }, result: { answer: 'a', reply: 'r', confidence: 'high', needsBuilder: false } })
    ],
    tickets: []
  }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const get = id => tasks.status().tasks.find(t => t.id === id)
const msg = r => r.content[0].text

test('a question from Google Chat becomes one queued ask; the same message twice gives the same task', () => {
  const a = tasks.ask({ text: 'Can you check why the odometer is wrong for EFS?', from: 'Emmad', space: 'spaces/BBB', message: 'spaces/BBB/messages/1', thread: 'spaces/BBB/threads/9', spaceName: 'QA' })
  assert.equal(a.kind, 'ask')
  assert.equal(a.status, 'queued')
  assert.equal(a.ask.from, 'Emmad')
  assert.equal(a.ask.thread, 'spaces/BBB/threads/9')
  assert.match(a.title, /^Emmad: Can you check/)
  assert.equal(tasks.ask({ text: 'again', from: 'Emmad', space: 'spaces/BBB', message: 'spaces/BBB/messages/1' }).id, a.id)
  assert.equal(tasks.ask({ text: 'What does the events export include?' }).ask.from, 'You', 'typed on the Tasks page')
  assert.throws(() => tasks.ask({ text: '  ' }), /no question/)
})

test('the answer is recorded and the task waits for the user', async () => {
  const c = agent.getChat('c-ans')
  let r = await tasks.onAnswer(c, { answer: 'x', confidence: 'low', needsBuilder: true })
  assert.ok(r.isError && /builderWhy/.test(msg(r)), 'a builder needs a reason')
  r = await tasks.onAnswer(c, { answer: 'x', confidence: 'low', needsBuilder: false })
  assert.ok(r.isError && /came from Google Chat: say in asks/.test(msg(r)), 'a Chat message needs what they ask for')
  r = await tasks.onAnswer(c, { asks: 'issue', request: 'vehicle 12 shows no trips today', answer: 'Trips need a closed ignition cycle; vehicle 12 has none today (postgres_fams_prod).', confidence: 'high', reply: 'It has had no full trip today yet.', needsBuilder: true, builderWhy: 'the trip job skips open cycles', builderMode: 'build', ticket: 'fm-9100', brief: 'trips.js:120' })
  assert.ok(!r.isError)
  agent.hooks.emit('turn_end', { chatId: 'c-ans', ok: true, text: '', stopped: false })
  const t = get('k-ans')
  assert.equal(t.status, 'ready')
  assert.equal(t.result.ticket, 'FM-9100')
  assert.match(t.log.at(-1).text, /Answered, high confidence · needs a builder/)
})

test('out of steps: the next step is a builder', () => {
  agent.hooks.emit('turn_end', { chatId: 'c-max', ok: false, text: 'error_max_turns', stopped: false })
  const t = get('k-max')
  assert.equal(t.status, 'ready')
  assert.equal(t.result.needsBuilder, true)
  assert.equal(t.result.builderMode, 'investigate')
})

// (the first time, it is reminded to call answer in its chat; that would start a real session, so the seed has it reminded)
test('an answer in prose after the reminder is kept as a low-confidence answer', () => {
  agent.hooks.emit('turn_end', { chatId: 'c-prose', ok: true, text: 'It is a config flag.', stopped: false })
  const t = get('k-prose')
  assert.equal(t.status, 'ready')
  assert.equal(t.result.answer, 'It is a config flag.')
  assert.equal(t.result.confidence, 'low')
})

test('the reply is sent only to a question from Google Chat, and only when there is one', async () => {
  await assert.rejects(tasks.sendAskReply('k-mine'), /not asked in Google Chat/)
  await assert.rejects(tasks.sendAskReply('k-noreply'), /no reply/)
  assert.match(tasks.complete('k-ans'), /the reply not sent/)
})

test('Start builder makes a ticket task that starts from the answer', async () => {
  await assert.rejects(tasks.askToBuilder('k-max'), /Which Jira ticket/)
  const line = await tasks.askToBuilder('k-max', { ticket: 'fm-9200', mode: 'investigate' })
  assert.match(line, /investigates FM-9200/)
  const b = tasks.status().tasks.find(t => t.ticket === 'FM-9200')
  assert.equal(b.kind, 'ticket')
  assert.equal(b.mode, 'investigate')
  assert.equal(b.status, 'queued')
  assert.equal(b.briefFrom, 'ask')
  assert.match(b.brief, /Usama asked the user in Google Chat: "Why does vehicle 12/)
  assert.match(b.brief, /ran out of its \d+ steps/)
  await assert.rejects(tasks.askToBuilder('k-max', { ticket: 'FM-9200' }), /already on it/)
  assert.equal(get('k-max').status, 'done', 'no reply to send, so the question is done')
})
