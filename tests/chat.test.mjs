// A Google Chat message goes straight to the answer agent (tasks.fromChat), all the time; a bare acknowledgement
// goes nowhere, and the Brain only hears of it as news.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const tasks = await server('tasks.js')
const agent = await server('agent.js')

test('acknowledgements and greetings go nowhere; anything with a question or real content goes to the answer agent', () => {
  for (const s of ['ok', 'Ok thanks 👍', 'theek hai bhai', '👍🙏', 'Thank you!', 'on it', 'hi', 'yes sir', 'ok, done', 'good morning', '']) assert.equal(tasks.chatter(s), true, s)
  for (const s of ['can you check the trips report?', 'the report is empty for nov', 'please look at FM-8624', 'ok, but the export fails', 'ok?', 'staging is down']) assert.equal(tasks.chatter(s), false, s)
})

test('a message becomes one question for the answer agent, once; the Brain hears of it as low news', () => {
  const news = []
  agent.hooks.on('task_event', e => news.push(e))
  const m = { text: 'Can you check why the odometer is wrong for EFS?', from: 'Emmad', space: 'spaces/BBB', message: 'spaces/BBB/messages/7', thread: 'spaces/BBB/threads/9', dm: true, url: 'https://chat.google.com/dm/BBB', at: '2026-12-13T09:00:00Z' }
  const t = tasks.fromChat(m)
  assert.equal(t.kind, 'ask')
  assert.equal(t.status, 'queued')
  assert.deepEqual([t.ask.from, t.ask.space, t.ask.thread, t.ask.dm], ['Emmad', 'spaces/BBB', 'spaces/BBB/threads/9', true])
  assert.equal(news.length, 1)
  assert.equal(news[0].low, true)
  assert.match(news[0].text, /The answer agent has it .*Do not call answer_question or draft a reply/)
  assert.equal(tasks.fromChat(m).id, t.id, 'the same message twice is the same task')
  assert.equal(news.length, 1, 'and the Brain is not told twice')
  assert.equal(tasks.fromChat({ ...m, text: 'thanks!', message: 'spaces/BBB/messages/8' }), null)
})
