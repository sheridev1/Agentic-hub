// A long session is compacted at config.limits.compactAtTokens, and the summary is never taken for the user's words.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const agent = await server('agent.js')

test('the window is the wanted size plus what the SDK keeps free', () => {
  assert.deepEqual(agent.compactSettings(400_000), { autoCompactWindow: 433_000 })
  assert.deepEqual(agent.compactSettings(), { autoCompactWindow: 433_000 }, 'config.json sets 400k')
  assert.deepEqual(agent.compactSettings(0), {})
  assert.deepEqual(agent.compactSettings(990_000), { autoCompactWindow: 1_000_000 })
})

test('a compaction summary is a line from Agent Hub, not a message of the user', () => {
  const message = { role: 'user', content: 'This session is being continued from a previous conversation' }
  const [line, ...rest] = agent.toItems({ type: 'user', uuid: 'u1', isCompactSummary: true, message })
  assert.equal(rest.length, 0)
  assert.equal(line.kind, 'text')
  assert.match(line.text, /compacted here/)
  assert.equal(agent.toItems({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'hi' } })[0].kind, 'user')
})
