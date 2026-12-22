// A ticket newly assigned to the user: it starts by itself while tasks.assigned is on (the demo), else only when it is
// labelled ai-ready; otherwise it waits for Start.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup({ chats: [], tasks: { tasks: [], tickets: [] } })
const { startsBy } = await server('tasks.js')

test('with tasks.assigned on, every new assignment starts by itself', () => {
  assert.equal(startsBy({ labels: [] }, { assigned: true, aiReady: true }), 'assigned')
  assert.equal(startsBy({ labels: ['ai-ready'] }, { assigned: true, aiReady: true }), 'assigned')
  assert.equal(startsBy({}, { assigned: true, aiReady: false }), 'assigned')
})

test('with it off, only an ai-ready label starts one', () => {
  const c = { assigned: false, aiReady: true }
  for (const l of ['ai-ready', 'AI_Ready', 'ai ready', 'aiready']) assert.equal(startsBy({ labels: [l] }, c), 'ai-ready', l)
  assert.equal(startsBy({ labels: ['ready', 'ai-ready-later'] }, c), '')
  assert.equal(startsBy({ labels: [] }, c), '')
  assert.equal(startsBy({ labels: ['ai-ready'] }, { assigned: false, aiReady: false }), '')
})
