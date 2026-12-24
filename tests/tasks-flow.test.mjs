// The task flow: typed commands, review comments starting and joining a task, the queue, and the git push path.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { git, gitRepo, server, setup } from './helpers.mjs'

const { dir } = setup()
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const gitjs = await server('git.js')

test('typed commands in a task chat', () => {
  const P = s => tasks.parseCommand(s)?.join() ?? null
  assert.equal(P('commit and push'), 'commit')
  assert.equal(P('Commit & push.'), 'commit')
  assert.equal(P('please commit and push it'), 'commit')
  assert.equal(P('commit and push anyway'), 'commit')
  assert.equal(P('push'), 'commit')
  assert.equal(P('post the reply'), 'reply')
  assert.equal(P('send the replies now'), 'reply')
  assert.equal(P('commit and push, then post the reply'), 'commit,reply')
  assert.equal(P('open the PR'), 'pr')
  assert.equal(P('ship it'), 'ship')
  assert.equal(P('Ship.'), 'ship')
  assert.equal(P('tell the team'), 'team')
  // anything longer is an instruction for the builder
  assert.equal(P('commit and push but change the message to fix: x'), null)
  assert.equal(P('why did you commit this?'), null)
  assert.equal(P('post the reply after fixing point 2'), null)
  assert.equal(P('ship it but first fix the test'), null)
})

const comment = (id, text) => ({ id, author: 'Emmad', at: new Date().toISOString(), path: 'src/a.vue', line: 10, text, url: `https://x/${id}` })
const find = pr => tasks.status().tasks.filter(t => t.pr === pr)

test('review comments start a task, and more comments join it', () => {
  agent.hooks.emit('review_comments', { pr: 6085, prTitle: 'tenant=fams fix: fm-7688 #time 1h event drawer arrow keys', url: 'https://bb/6085', branch: 'feature/FM-7688-x', comments: [comment(1, 'Down on the last row should wait'), comment(2, 'Tab total looks wrong')] })
  let [t] = find(6085)
  assert.equal(t.status, 'queued')
  assert.equal(t.kind, 'pr-comments')
  assert.match(t.title, /^#6085 FM-7688/)
  assert.equal(t.waitingComments, 2)
  assert.match(t.note, /free builder/) // slots are 0 in tests
  agent.hooks.emit('review_comments', { pr: 6085, prTitle: 'x', url: 'u', branch: 'feature/FM-7688-x', comments: [comment(2, 'Tab total looks wrong'), comment(3, 'Keep the sort?')] })
  assert.equal(find(6085).length, 1)
  ;[t] = find(6085)
  assert.equal(t.waitingComments, 3, 'a repeated comment is not added twice')
  assert.equal(tasks.activeFor({ pr: 6085 })?.id, t.id)
  assert.ok(tasks.activeFor({ branch: 'feature/FM-7688-x' }))
  assert.equal(tasks.activeFor({ pr: 1 }), undefined)
})

test('a closed task does not take new comments; they start a fresh one', () => {
  const [t] = find(6085)
  assert.equal(tasks.dismiss(t.id).status, 'closed')
  agent.hooks.emit('review_comments', { pr: 6085, prTitle: 'x', url: 'u', branch: 'feature/FM-7688-x', comments: [comment(4, 'One more thing here')] })
  assert.equal(find(6085).filter(x => x.status === 'queued').length, 1)
})

test('git: push to a branch with another name, merge new remote commits, never to develop', async () => {
  const remote = path.join(dir, 'remote.git')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', remote)
  const main = gitRepo(dir, 'main')
  git(main, 'remote', 'add', 'origin', remote)
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n')
  git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'init'); git(main, 'push', '-q', 'origin', 'develop')
  const repo = { name: 'sandbox', path: main, remote: 'origin', baseBranch: 'develop' }
  const wt = path.join(dir, 'wt')
  git(main, 'fetch', '-q', 'origin')
  git(main, 'worktree', 'add', '-q', '-b', 'agent/abc12345', wt, 'origin/develop')
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\ntwo\n')
  fs.writeFileSync(path.join(wt, 'shot.png'), 'x') // a leftover that must not be committed
  assert.deepEqual(await gitjs.changeSize(wt, ['a.txt']), { added: 1, removed: 0 })

  let r = await gitjs.commitAndPush(repo, { path: wt, branch: 'agent/abc12345', remoteBranch: 'feature/FM-1-new', files: ['a.txt'], message: 'fix: fm-1 #time 10m first' })
  assert.ok(r.pushed && r.created && r.merged === 0, 'a new remote branch is created')
  assert.notEqual(git(main, 'ls-remote', '--heads', 'origin', 'feature/FM-1-new'), '')
  assert.match(git(wt, 'status', '--porcelain'), /shot\.png/, 'the unlisted file stays uncommitted')

  const other = path.join(dir, 'other')
  git(dir, 'clone', '-q', '-b', 'feature/FM-1-new', remote, other)
  git(other, 'config', 'user.email', 'o@example.com'); git(other, 'config', 'user.name', 'o')
  fs.writeFileSync(path.join(other, 'b.txt'), 'theirs\n')
  git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'theirs'); git(other, 'push', '-q')
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\ntwo\nthree\n')
  r = await gitjs.commitAndPush(repo, { path: wt, branch: 'agent/abc12345', remoteBranch: 'feature/FM-1-new', files: ['a.txt'], message: 'fix: fm-1 #time 10m second' })
  assert.ok(r.pushed && !r.created && r.merged === 1, 'their commit is merged in before the push')
  await assert.rejects(gitjs.commitAndPush(repo, { path: wt, branch: 'agent/abc12345', remoteBranch: 'develop', files: ['a.txt'], message: 'x' }), /Refusing to push straight to develop/)

  // a commit that was made although git commit was reported as failed: a second try pushes it, and commits nothing
  const count = () => Number(git(wt, 'rev-list', '--count', 'HEAD'))
  fs.appendFileSync(path.join(wt, 'a.txt'), 'four\n')
  git(wt, 'add', 'a.txt'); git(wt, 'commit', '-q', '-m', 'fix: fm-1 #time 10m third')
  let n = count()
  const again = { path: wt, branch: 'agent/abc12345', remoteBranch: 'feature/FM-1-new', files: ['a.txt'] }
  await assert.rejects(gitjs.commitAndPush(repo, { ...again, message: 'fix: another message' }), /Not changed in/, 'another commit is not taken for it')
  r = await gitjs.commitAndPush(repo, { ...again, message: 'fix: fm-1 #time 10m third' })
  assert.ok(r.pushed && count() === n)
  assert.match(git(wt, 'ls-remote', 'origin', 'refs/heads/feature/FM-1-new'), new RegExp(`^${git(wt, 'rev-parse', 'HEAD')}`))
  // git commit makes the commit and then fails: it goes on to the push. A real failure still stops it.
  const hook = path.join(main, '.git', 'hooks', 'pre-commit')
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  fs.writeFileSync(hook, '#!/bin/sh\ngit commit -q --no-verify -m "fix: fm-1 #time 10m fourth"\nexit 1\n', { mode: 0o755 })
  fs.appendFileSync(path.join(wt, 'a.txt'), 'five\n')
  n = count()
  r = await gitjs.commitAndPush(repo, { ...again, message: 'fix: fm-1 #time 10m fourth' })
  assert.ok(r.pushed && count() === n + 1)
  fs.writeFileSync(hook, '#!/bin/sh\necho lint error >&2\nexit 1\n', { mode: 0o755 })
  fs.appendFileSync(path.join(wt, 'a.txt'), 'six\n')
  await assert.rejects(gitjs.commitAndPush(repo, { ...again, message: 'fix: fm-1 #time 10m fifth' }), /git commit failed: lint error/)
  fs.unlinkSync(hook)
  git(wt, 'reset', '-q', '--hard')

  // catchUp: fast-forward a clean worktree, leave one with uncommitted changes alone
  fs.unlinkSync(path.join(wt, 'shot.png'))
  git(other, 'pull', '-q', '--no-rebase')
  fs.writeFileSync(path.join(other, 'c.txt'), 'more\n')
  git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'more'); git(other, 'push', '-q')
  let cu = await gitjs.catchUp(wt, 'origin', 'feature/FM-1-new')
  assert.ok(cu.behind === 1 && cu.merged)
  fs.writeFileSync(path.join(other, 'd.txt'), 'again\n')
  git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'again'); git(other, 'push', '-q')
  fs.writeFileSync(path.join(wt, 'a.txt'), 'dirty\n')
  cu = await gitjs.catchUp(wt, 'origin', 'feature/FM-1-new')
  assert.ok(cu.behind === 1 && !cu.merged && cu.dirty)
  assert.ok(await gitjs.remoteHas(wt, 'origin', 'feature/FM-1-new'))
  assert.ok(!(await gitjs.remoteHas(wt, 'origin', 'feature/nope')))
})

test('"bring changes to local" is done by Agent Hub, not the builder', () => {
  const P = s => tasks.parseCommand(s)?.join() ?? null
  for (const s of ['bring changes to local tre', 'bring changes to local', 'Bring the changes to my local checkout', 'apply the changes to my checkout please', 'bring changes to local and stash mine']) assert.equal(P(s), 'local', s)
  assert.equal(P('bring changes to local after fixing the test'), null)
})
