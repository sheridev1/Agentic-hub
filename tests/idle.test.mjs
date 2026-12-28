// When a session is idle and may be closed: never while it still works, and not after the leftover of a cut-off turn.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
setup({ chats: [{ id: 'c1', title: 't', repo: 'web-app', cwd: '.', kind: 'chat', status: 'running', started: true, createdAt: now, updatedAt: now, costUsd: 0 }] })
const agent = await server('agent.js')
const { onMessage, runtimes } = agent.turns
const status = () => agent.getChat('c1').status
const ends = []
agent.hooks.on('turn_end', e => ends.push(e))
const session = over => {
  const rt = { inbox: { items: [], push () {} }, lastCost: 0, pending: 1, q: { mcpServerStatus: async () => [] }, ...over }
  runtimes.set('c1', rt)
  ends.length = 0
  return rt
}
const result = (text = 'done') => ({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0 })
const step = over => ({ type: 'assistant', uuid: 'a', message: { model: 'claude-opus-5-6', content: [] }, ...over })
afterEach(() => { const rt = runtimes.get('c1'); clearTimeout(rt.idleTimer); clearTimeout(rt.turnTimer); runtimes.clear() })

test('a message sent when the turn ends keeps the session open', () => {
  const rt = session()
  agent.hooks.once('turn_end', () => agent.send('c1', 'call report_result'))
  onMessage('c1', rt, result())
  assert.equal(rt.idle, false)
  assert.equal(rt.idleTimer._destroyed, true)
  assert.equal(status(), 'running')
})

test('the empty result of a cut-off turn ends nothing; the real one does', () => {
  const rt = session({ resumed: true })
  onMessage('c1', rt, step({ message: { model: '<synthetic>', content: [] } }))
  onMessage('c1', rt, result(''))
  assert.equal(ends.length, 0)
  assert.equal(status(), 'running')
  onMessage('c1', rt, step())
  onMessage('c1', rt, result('answer'))
  assert.deepEqual(ends.map(e => e.text), ['answer'])
  assert.equal(status(), 'idle')
  assert.equal(rt.idle, true)
})

test('a slash command that ends with nothing to say still ends', () => {
  const rt = session({ resumed: true, command: true })
  onMessage('c1', rt, result(''))
  assert.equal(ends.length, 1)
})

test('a session that goes on by itself is running again; a sub-agent alone only keeps it open', () => {
  const rt = session()
  onMessage('c1', rt, result())
  const first = rt.idleTimer
  onMessage('c1', rt, step({ parent_tool_use_id: 'x' }))
  assert.equal(status(), 'idle')
  assert.notEqual(rt.idleTimer, first)
  onMessage('c1', rt, step())
  assert.equal(status(), 'running')
  assert.equal(rt.idle, false)
})
