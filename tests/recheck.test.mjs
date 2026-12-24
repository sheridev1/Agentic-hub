// After the first code-review and QA, a small change needs a quick check, not the whole round again; small changes add
// up from the last real round, and a sensitive or bigger change still needs it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-recheck-'))
const wt = path.join(tmp, 'wt')
git(tmp, 'init', '-q', '-b', 'develop', wt)
git(wt, 'config', 'user.email', 'test@example.com'); git(wt, 'config', 'user.name', 'test')
const write = (f, n, tag = 'x') => fs.writeFileSync(path.join(wt, f), Array.from({ length: n }, (_, i) => `${tag}${i}`).join('\n') + '\n')
write('a.js', 5)
// as in a real worktree: node_modules is a link, and ignored
fs.writeFileSync(path.join(wt, '.gitignore'), 'node_modules\n')
fs.mkdirSync(path.join(tmp, 'deps')); fs.symlinkSync(path.join(tmp, 'deps'), path.join(wt, 'node_modules'), 'junction')
git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'init')
write('a.js', 100); write('new.js', 20)
const now = Date.now()
setup({
  chats: [{ id: 'c1', title: 't', repo: 'web-app', cwd: wt, worktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now }],
  tasks: { tasks: [{ id: 'k-1', kind: 'ticket', ticket: 'FM-1', chatId: 'c1', worktree: wt, branch: 'feature/FM-1-x', status: 'running', commentIds: [], newComments: [], log: [], title: 'x' }], tickets: [] }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const G = await server('git.js')
const chat = agent.getChat('c1')
const msg = r => r.content[0].text
const report = over => tasks.onReport(chat, { status: 'ready', summary: 's', points: [], files: ['a.js', 'new.js'], qa: { status: 'passed', summary: 'ok' }, review: { ran: true, summary: 'clean' }, commitMessage: 'fix: fm-1 #time 10m x', ...over })
const gate = () => tasks.status().tasks[0].gate
const round = async at => { const tree = await G.snapshotTree(wt); Object.assign(chat, { codeChangedAt: at - 10, reviewedAt: at, lessonsAt: at, qaAt: at, reviewedTree: tree, qaTree: tree }) }
const edit = (at, fn) => { fn(); chat.codeChangedAt = at }

test('a snapshot has uncommitted and new files, and leaves the index and the status alone', async () => {
  const before = git(wt, 'status', '--porcelain')
  const tree = await G.snapshotTree(wt)
  assert.match(git(wt, 'ls-tree', '--name-only', tree), /new\.js/)
  assert.equal(git(wt, 'status', '--porcelain'), before)
})

test('the first round is asked for in full', async () => {
  assert.match(msg(await tasks.checkPlan(chat)), /first run, on the whole diff, args "medium"[\s\S]*qa agent: first run/)
  chat.codeChangedAt = 1000
  assert.ok((await report()).isError)
})

test('a small fix after it: a quick check is enough, and has to be named', async () => {
  await round(2000)
  edit(3000, () => fs.appendFileSync(path.join(wt, 'a.js'), 'one more\n'))
  assert.match(msg(await tasks.checkPlan(chat)), /code-review: do NOT run it again\. Only 1 line in a\.js[\s\S]*qa agent: do NOT run it again/)
  let r = await report()
  assert.ok(r.isError && /quickCheck/.test(msg(r)))
  r = await report({ quickCheck: 'npm run lint: clean; jest a.test.js: 4 passed' })
  assert.ok(!r.isError, msg(r))
  assert.ok(gate().ok, gate().why)
})

test('small changes add up from the last real round', async () => {
  edit(Date.now() + 1000, () => write('new.js', 60, 'y'))
  const r = await report({ quickCheck: 'lint clean' })
  assert.ok(r.isError && /code-review/.test(msg(r)))
  assert.match(msg(await tasks.checkPlan(chat)), /args "low", only on what changed/)
})

test('after a failed QA, a small fix goes back to QA for the failed checks only', async () => {
  await round(Date.now() + 2000)
  assert.ok(!(await report({ status: 'blocked', qa: { status: 'failed', summary: 'x' } })).isError)
  edit(Date.now() + 3000, () => fs.appendFileSync(path.join(wt, 'a.js'), 'fix\n'))
  assert.match(msg(await tasks.checkPlan(chat)), /failed checks only/)
  const r = await report({ quickCheck: 'lint clean' })
  assert.ok(r.isError && /qa agent/.test(msg(r)))
})

test('levels: none for tests and docs, full for sensitive files or when it is not known', () => {
  const L = d => tasks.recheckLevel(d, { files: 3, lines: 40 }).level
  assert.equal(L([{ file: 'README.md', lines: 90 }, { file: 'tests/a.js', lines: 90 }, { file: 'src/x.test.js', lines: 90 }]), 'none')
  assert.equal(L([{ file: 'src/x.js', lines: 40 }]), 'quick')
  assert.equal(L([{ file: 'src/x.js', lines: 41 }]), 'full')
  assert.equal(L([{ file: 'src/modules/auth/login.js', lines: 1 }]), 'full')
  assert.equal(L([1, 2, 3, 4].map(i => ({ file: `s${i}.js`, lines: 1 }))), 'full')
  assert.equal(L(null), 'full')
})

test('a sensitive file brings in the security reviewer, other files do not', async () => {
  Object.assign(chat, { reviewedAt: 0, qaAt: 0 })
  assert.doesNotMatch(msg(await tasks.checkPlan(chat)), /security-reviewer/)
  write('login.js', 3)
  assert.match(msg(await tasks.checkPlan(chat)), /security-reviewer agent: run it once[^\n]*login\.js/)
})

test('a repeat of code-review or QA after a small change is refused once, then let through; a real change is not refused', async () => {
  write('login.js', 0)
  fs.rmSync(path.join(wt, 'login.js'))
  await round(Date.now() + 5000)
  await report({ status: 'blocked', qa: { status: 'passed', summary: 'ok' } })
  assert.match(await tasks.repeatWhy(chat, 'review'), /no source file changed since/)
  fs.appendFileSync(path.join(wt, 'a.js'), 'tiny\n')
  assert.match(await tasks.repeatWhy(chat, 'review'), /only 1 line in a\.js changed since[\s\S]*quick check/)
  const passed = () => tasks.quickChecks(chat, {}, async () => [{ name: 'Lint', total: 1, failed: [] }])
  await passed()
  assert.equal(await tasks.repeatWhy(chat, 'review'), '', 'asked again for the same code: it runs')
  assert.match(await tasks.repeatWhy(chat, 'qa'), /qa agent already ran/)
  write('new.js', 90, 'z')
  assert.match(await tasks.repeatWhy(chat, 'review'), /run quick_checks first/, 'a real change: the cheap checks, then the review')
  await passed()
  assert.equal(await tasks.repeatWhy(chat, 'review'), '')
})

test('an edit made with a shell script counts, though no edit tool ran', async () => {
  await round(Date.now() + 6000)
  chat.codeChangedAt = 0
  write('new.js', 200, 'q')
  const r = await report({ quickCheck: 'lint clean' })
  assert.ok(r.isError && /code-review/.test(msg(r)), msg(r))
})
