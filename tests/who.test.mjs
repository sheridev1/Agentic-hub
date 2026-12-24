// Agent Hub's own messages are told apart from the user's, new (marked) and old (by how they start).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MARK, readMessage } from '../server/who.js'

test('a marked message is Agent Hub\'s, and the mark is not shown', () => {
  assert.deepEqual(readMessage(`${MARK}\nDo this next`), { text: 'Do this next', auto: 'Instructions from Agent Hub', stopped: false })
  assert.equal(readMessage(`[Agent Hub, not the user] Since your last turn: x\n\n${MARK}\nTicket FM-1 "x"`).auto, 'Task instructions')
})
test('old prompts are known by how they start', () => {
  for (const t of ['Ticket FM-1 "x"', 'You ended without calling report_result. Call it now', 'Ann Lee asked the user in a direct message on Google Chat (24/12/2026):', 'Ann asked the user in [V5] Tech on Google Chat (x)', 'Agent Hub restarted while you were working', '<task-notification> x']) assert.ok(readMessage(t).auto, t)
})
test('what the user typed stays theirs, without the note Agent Hub put in front', () => {
  for (const t of ['pause it for now', 'does we need Qa', 'ticket FM-1 is done', 'Sam asked the user to log in again', 'try again']) assert.deepEqual(readMessage(t), { text: t, auto: '', stopped: false })
  assert.deepEqual(readMessage('[Agent Hub, not the user] Since your last turn: committed abc\n\nok'), { text: 'ok', auto: '', stopped: false })
  assert.ok(readMessage('[Request interrupted by user]').stopped)
})
