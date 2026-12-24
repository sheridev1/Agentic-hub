// code-review starts only after lint and the related tests passed on the code as it is; nothing here may leave a task stuck.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-quick-'))
const wt = path.join(tmp, 'wt')
git(tmp, 'init', '-q', '-b', 'develop', wt)
git(wt, 'config', 'user.email', 'test@example.com'); git(wt, 'config', 'user.name', 'test')
const write = (f, s) => fs.writeFileSync(path.join(wt, f), s)
write('a.js', 'one\n'); write('notes.md', 'x\n'); write('.gitignore', 'node_modules\n')
git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'init')
const now = Date.now()
setup({
  chats: [{ id: 'c1', title: 't', repo: 'web-app', cwd: wt, worktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now }],
  tasks: { tasks: [{ id: 'k-1', kind: 'ticket', ticket: 'FM-1', chatId: 'c1', worktree: wt, branch: 'feature/FM-1-x', status: 'running', commentIds: [], newComments: [], log: [], title: 'x' }], tickets: [] }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const { runChecks } = await server('quickcheck.js')
const chat = agent.getChat('c1')
const msg = r => r.content[0].text
const clean = async () => [{ name: 'Lint', total: 1, failed: [] }, { name: 'Jest', total: 3, failed: [] }]
const broken = async () => [{ name: 'Lint', total: 1, failed: [] }, { name: 'Jest', total: 3, failed: [{ file: 'a.test.js', name: 'adds up', why: 'expected 2' }] }]

test('a change without code needs no checks', async () => {
  write('notes.md', 'y\n')
  assert.equal(await tasks.repeatWhy(chat, 'review'), '')
})

test('code-review waits for the checks; the qa agent does not ask for them', async () => {
  write('a.js', 'two\n')
  assert.match(await tasks.repeatWhy(chat, 'review'), /run quick_checks first/)
  assert.match(await tasks.repeatWhy(chat, 'review'), /run quick_checks first/, 'asking twice does not get past it')
  assert.equal(await tasks.repeatWhy(chat, 'qa'), '')
  assert.match(msg(await tasks.checkPlan(chat)), /quick_checks: run it first/)
})

test('a failure names the test and keeps the review closed', async () => {
  const r = await tasks.quickChecks(chat, {}, broken)
  assert.ok(r.isError)
  assert.match(msg(r), /a\.test\.js · adds up: expected 2/)
  assert.match(await tasks.repeatWhy(chat, 'review'), /failed the last time/)
})

test('a test that failed before the change is passed over only with a reason', async () => {
  assert.ok((await tasks.quickChecks(chat, { alreadyFailing: [{ name: 'adds up', why: ' ' }] }, broken)).isError)
  assert.ok(!(await tasks.quickChecks(chat, { alreadyFailing: [{ name: 'adds up', why: 'fails on develop too' }] }, broken)).isError)
  assert.equal(await tasks.repeatWhy(chat, 'review'), '')
})

test('passed: review opens, and closes again when the code changes', async () => {
  assert.ok(!(await tasks.quickChecks(chat, {}, clean)).isError)
  assert.equal(await tasks.repeatWhy(chat, 'review'), '')
  write('notes.md', 'z\n')
  assert.equal(await tasks.repeatWhy(chat, 'review'), '', 'not for a text file')
  write('a.js', 'three\n')
  assert.match(await tasks.repeatWhy(chat, 'review'), /changed since they last passed/)
})

test('tools that are missing or cannot run never hold a task up', async () => {
  const parts = await runChecks(wt, ['a.js'])
  assert.ok(parts.every(p => p.note), JSON.stringify(parts))
  assert.ok(!(await tasks.quickChecks(chat)).isError)
  write('a.js', 'four\n')
  assert.ok(!(await tasks.quickChecks(chat, {}, async () => { throw new Error('boom') })).isError)
  assert.equal(await tasks.repeatWhy(chat, 'review'), '')
})

test('what the runners report: a file that does not load is a failure, a crash is never a pass', async () => {
  const mods = path.join(tmp, 'repo', 'node_modules', 'vitest')
  fs.mkdirSync(mods, { recursive: true })
  const says = async (json, code = 0, out = '') => {
    fs.writeFileSync(path.join(mods, 'vitest.mjs'), `import fs from 'node:fs'
fs.writeFileSync(process.argv.find(a => a.startsWith('--outputFile.json=')).slice(18), ${JSON.stringify(JSON.stringify(json))})
console.log(${JSON.stringify(out)}); process.exitCode = ${code}`)
    return (await runChecks(path.join(tmp, 'repo'), ['src/frontend/a.vue'])).find(p => p.name === 'Vitest')
  }
  const name = path.join(tmp, 'repo', 'a.test.js')
  assert.deepEqual(await says({ numTotalTests: 2, testResults: [{ name, status: 'passed', message: '', assertionResults: [{ status: 'passed' }, { status: 'passed' }] }] }), { name: 'Vitest', total: 2, failed: [] })
  assert.deepEqual((await says({ numTotalTests: 0, testResults: [{ name, status: 'passed', message: 'broken on purpose', assertionResults: [] }] }, 1)).failed, [{ file: 'a.test.js', name: 'the test file does not run', why: 'broken on purpose' }])
  assert.match((await says({ numTotalTests: 0, testResults: [] }, 0, 'Unhandled Error\nRangeError: must not conflict')).note, /RangeError: must not conflict/)
  assert.ok((await says({ numTotalTests: 1, testResults: [] }, 1)).note, 'an error exit without a failed test')
})
