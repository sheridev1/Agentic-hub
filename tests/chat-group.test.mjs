// Several Google Chat messages that belong together are one question with one reply (tasks.fromChat), and the words
// that send that reply from the answer chat.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const at = min => new Date(now + min * 60e3).toISOString()
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'ask', status: 'idle', started: true, createdAt: now, updatedAt: now, ...extra })
const seeded = (id, space, over = {}, ask = {}) => ({ id, kind: 'ask', chatId: `c-${id}`, status: 'ready', title: id, log: [], newComments: [], commentIds: [], result: { answer: 'a', reply: 'r', confidence: 'high', needsBuilder: false, at: now }, ...over, ask: { text: 'first', from: 'Ali', space, message: `${space}/messages/1`, thread: `${space}/threads/1`, dm: true, at: at(0), ...ask } })
const old = (id, n, min, from = 'Zed') => ({ id, kind: 'ask', status: 'queued', title: id, log: [], newComments: [], commentIds: [], ask: { text: `part ${n}`, from, space: 'spaces/OLD', message: `spaces/OLD/messages/${n}`, thread: `spaces/OLD/threads/${n}`, dm: true, at: at(min) } })
setup({
  chats: ['ready', 'run', 'sent', 'send'].map(x => chat(`c-${x}`)),
  tasks: {
    tasks: [
      seeded('ready', 'spaces/R', { followUpText: 'send it' }),
      seeded('run', 'spaces/W', { status: 'running', result: null }),
      seeded('sent', 'spaces/S', { status: 'done' }, { replySentAt: now }),
      seeded('send', 'spaces/N', { followUpAt: now, followUpText: 'send it', result: { answer: 'a', reply: 'r', send: true, confidence: 'high', needsBuilder: false, at: now + 5 }, reported: true }, { unheard: ['one more'] }),
      old('o3', 3, 2), old('o1', 1, 0), old('o2', 2, 1), old('o4', 4, 1, 'Other')
    ],
    tickets: []
  }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const get = id => tasks.status().tasks.find(t => t.id === id)
let n = 100
const say = (text, min, over = {}) => { const id = ++n; return tasks.fromChat({ text, from: 'Ali', space: 'spaces/A', message: `spaces/A/messages/${id}`, thread: `spaces/A/threads/${id}`, dm: true, at: at(min), ...over }) }

test('messages of one person in a DM close together are one question, though each has its own thread', () => {
  const a = say('can you check the preview', 0)
  const b = say('https://jira.example.com/browse/FM-1', 1)
  assert.equal(b.id, a.id)
  assert.equal(b.ask.text, 'can you check the preview\nhttps://jira.example.com/browse/FM-1')
  assert.equal(say('how do I test it', 25).id, a.id, 'counted from their last message')
  assert.equal(tasks.fromChat({ text: 'again', from: 'Ali', space: 'spaces/A', message: b.ask.messages[1], dm: true, at: at(1) }).ask.text.split('\n').length, 3, 'a message read twice is not added twice')
  assert.notEqual(say('something new', 90).id, a.id, 'a long gap starts a new question')
})

test('someone else, another chat, or another thread of a space is a separate question', () => {
  const a = say('is it up?', 0, { space: 'spaces/G', dm: false, thread: 'T1' })
  assert.equal(say('and the api?', 1, { space: 'spaces/G', dm: false, thread: 'T1' }).id, a.id)
  assert.notEqual(say('other topic?', 1, { space: 'spaces/G', dm: false, thread: 'T2' }).id, a.id)
  assert.notEqual(say('me too?', 1, { space: 'spaces/G', dm: false, thread: 'T1', from: 'Sara' }).id, a.id)
})

test('more after the answer: it is worked out again, and the old reply cannot go out meanwhile', async () => {
  assert.equal(say('also check vehicle 14', 5, { space: 'spaces/R' }).id, 'ready')
  const t = get('ready')
  assert.equal(t.status, 'queued')
  assert.deepEqual(t.ask.unheard, ['also check vehicle 14'])
  assert.equal(t.followUpText, '', 'an earlier "send it" does not send the new reply')
  await assert.rejects(tasks.sendAskReply('ready'), /wrote more/)
})

test('more while the agent works: the turn ends, then it goes back in the queue', () => {
  say('and the trailer', 2, { space: 'spaces/W' })
  assert.equal(get('run').status, 'running')
  agent.hooks.emit('turn_end', { chatId: 'c-run', ok: true, text: '', stopped: false })
  assert.equal(get('run').status, 'queued')
})

test('more while "send it" is being handled: nothing is sent', () => {
  agent.hooks.emit('turn_end', { chatId: 'c-send', ok: true, text: '', stopped: false })
  assert.equal(get('send').status, 'queued')
  assert.ok(!get('send').ask.replySentAt)
})

test('after the reply was sent, the next message is a new question', () => {
  assert.notEqual(say('one more thing?', 3, { space: 'spaces/S' }).id, 'sent')
})

test('at start-up, queued messages from before the grouping are joined, in the order they were written', () => {
  tasks.joinQueued()
  assert.equal(get('o1').ask.text, 'part 1\npart 2\npart 3')
  assert.deepEqual(['o2', 'o3', 'o4'].map(id => get(id)?.status || 'closed'), ['closed', 'closed', 'queued'])
})

test('plain ways to say send', () => {
  for (const s of ['send', 'send it', 'post the answer', 'post the reply', 'send the reply to him', 'yes send it', 'bhej do', 'reply kar do', 'usko reply bhej do', 'jawab de do']) assert.equal(tasks.isSendReply(s), true, s)
  for (const s of ['do not send it', 'make the reply shorter', 'post the answer after you check prod', 'kar do', 'reply']) assert.equal(tasks.isSendReply(s), false, s)
})
