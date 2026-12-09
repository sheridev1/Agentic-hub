// Bringing a task's changes into the user's checkout: its branch at the worktree's commit (unpushed commits too), its
// uncommitted changes and new files on top; the user's own uncommitted work refused unless stashed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

setup()
const { toLocal, describe } = await server('tolocal.js')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tolocal-'))
const main = path.join(tmp, 'main')
git(tmp, 'init', '-q', '-b', 'develop', main)
git(main, 'config', 'user.email', 'test@example.com'); git(main, 'config', 'user.name', 'test')
const write = (dir, f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s) }
write(main, 'a.txt', 'one\n'); write(main, 'b.txt', 'b\n')
git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'init')
// the task's worktree: a commit not pushed anywhere, then uncommitted work, a new file and a leftover screenshot
const wt = path.join(tmp, 'wt')
git(main, 'worktree', 'add', '-q', '-b', 'agent/aaaa1111', wt, 'develop')
write(wt, 'b.txt', 'b2\n'); git(wt, 'commit', '-qam', 'fix: fm-1 b')
write(wt, 'a.txt', 'one\ntwo\n'); write(wt, 'src/new.js', 'export {}\n'); write(wt, 'shot.png', 'x')

test('a dry run changes nothing and says what it would do', async () => {
  const r = await toLocal({ worktree: wt, branch: 'feature/FM-1-x', files: ['a.txt', 'src/new.js'], main, dryRun: true })
  assert.match(r.plan.join(' | '), /make feature\/FM-1-x at the task's commit .* \| apply 2 changed file\(s\), uncommitted: a\.txt, src\/new\.js/)
  assert.deepEqual(r.left, ['shot.png'])
  assert.equal(git(main, 'branch', '--show-current'), 'develop')
})

test('the user\'s own uncommitted work is refused, or stashed when asked', async () => {
  write(main, 'b.txt', 'mine\n')
  await assert.rejects(toLocal({ worktree: wt, branch: 'feature/FM-1-x', main }), /Your checkout has uncommitted changes, so nothing was changed: b\.txt/)
  assert.equal(git(main, 'branch', '--show-current'), 'develop')
  const r = await toLocal({ worktree: wt, branch: 'feature/FM-1-x', files: ['a.txt', 'src/new.js'], main, stash: true })
  assert.equal(r.stashed, true)
  assert.match(git(main, 'stash', 'list'), /to-local: before feature\/FM-1-x/)
  // the branch at the task's commit (its unpushed commit too), the uncommitted change and the new file on top
  assert.equal(git(main, 'branch', '--show-current'), 'feature/FM-1-x')
  assert.equal(git(main, 'rev-parse', 'HEAD'), git(wt, 'rev-parse', 'HEAD'))
  assert.equal(fs.readFileSync(path.join(main, 'b.txt'), 'utf8').replace(/\r/g, ''), 'b2\n')
  assert.equal(fs.readFileSync(path.join(main, 'a.txt'), 'utf8').replace(/\r/g, ''), 'one\ntwo\n')
  assert.ok(fs.existsSync(path.join(main, 'src/new.js')))
  assert.ok(!fs.existsSync(path.join(main, 'shot.png')), 'a leftover outside the report stays behind')
  assert.equal(r.identical, true)
  assert.match(describe(r, main), /git stash pop brings them back.*backend files too.*git checkout develop/)
})

test('a branch of the same name with other commits is not overwritten', async () => {
  git(main, 'stash', '-q', '-u'); git(main, 'checkout', '-q', 'develop')
  git(main, 'branch', '-q', 'feature/FM-2-y', 'develop')
  git(main, 'checkout', '-q', 'feature/FM-2-y'); write(main, 'c.txt', 'c\n'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'other'); git(main, 'checkout', '-q', 'develop')
  await assert.rejects(toLocal({ worktree: wt, branch: 'feature/FM-2-y', main }), /different commits/)
})
