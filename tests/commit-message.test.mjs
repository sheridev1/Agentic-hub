// Commit messages the repo's commit-msg hook accepts: the type first, tenant= moved out, #time with spaces.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const { commitMessage } = await server('tasks.js')

test('the FM-7688 message the hook rejected becomes one it accepts', () => {
  const r = commitMessage("tenant=iwmp fix: fm-7688 #time 1h30m up/down leave the drawer's event alone in a dialog over it")
  assert.equal(r.message, "fix: fm-7688 #time 1h 30m up/down leave the drawer's event alone in a dialog over it")
  assert.equal(r.tenant, 'iwmp')
  assert.ok(r.ok)
})

test('a good message is left as it is', () => {
  const r = commitMessage('feat: FM-100 #time 1h add login module')
  assert.equal(r.message, 'feat: FM-100 #time 1h add login module')
  assert.ok(r.ok && !r.tenant)
})

test('#time keeps its units, with spaces between them', () => {
  assert.equal(commitMessage('fix: fm-1 #time 2h15m x').message, 'fix: fm-1 #time 2h 15m x')
  assert.equal(commitMessage('fix: fm-1 #time 1d4h30m x').message, 'fix: fm-1 #time 1d 4h 30m x')
  assert.equal(commitMessage('fix: fm-1 #time 1h 30m x').message, 'fix: fm-1 #time 1h 30m x')
  assert.equal(commitMessage('fix: fm-1 #time 1.5h x').message, 'fix: fm-1 #time 1.5h x')
})

test('a message without the type up front is not ok', () => {
  assert.ok(!commitMessage('FM-7461 #time 1h refused a consumer').ok)
  assert.ok(!commitMessage('Fix: fm-1 x').ok, 'the type is lower case')
  assert.ok(!commitMessage('').ok)
})

test('only the first line counts', () => {
  assert.equal(commitMessage('fix: fm-1 #time 10m one line\nsecond line').message, 'fix: fm-1 #time 10m one line')
})
