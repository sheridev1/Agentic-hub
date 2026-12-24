// Work for the same ticket pushed from somewhere else while a task had its own new branch: found before a resume, and
// said in plain words when Ship runs into it, with nothing pushed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import * as git from '../server/git.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-pushed-'))
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=Ann', '-c', 'user.email=a@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
const origin = path.join(tmp, 'origin.git')
g(tmp, 'init', '-q', '--bare', '-b', 'develop', origin)
const clone = name => {
  const d = path.join(tmp, name)
  g(tmp, 'clone', '-q', '-c', 'core.autocrlf=false', origin, d) // the files as written, on Windows too
  g(d, 'config', 'user.name', 'Ann'); g(d, 'config', 'user.email', 'a@example.com')
  return d
}
const put = (d, text) => fs.writeFileSync(path.join(d, 'a.txt'), text)
const seed = clone('seed')
put(seed, 'one\n'); g(seed, 'add', '.'); g(seed, 'commit', '-qm', 'base'); g(seed, 'push', '-q', 'origin', 'HEAD:develop')
const here = clone('here')
g(here, 'checkout', '-qb', 'agent/x')

test('nothing is found while the branch is not on the remote', async () => {
  assert.deepEqual(await git.pushedElsewhere(here, 'origin', 'bugfix/FM-1-x'), [])
})
test('work pushed elsewhere is named, and Ship says so and publishes nothing', async () => {
  put(seed, 'theirs\n'); g(seed, 'commit', '-qam', 'fix: fm-1 theirs'); g(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/bugfix/FM-1-x')
  const found = await git.pushedElsewhere(here, 'origin', 'bugfix/FM-1-x')
  assert.equal(found.length, 1)
  assert.match(found[0], /fix: fm-1 theirs" by Ann/)
  const before = g(origin, 'rev-parse', 'bugfix/FM-1-x')
  put(here, 'mine\n')
  await assert.rejects(git.commitAndPush({ name: 'here', path: here, remote: 'origin', baseBranch: 'develop' }, { path: here, branch: 'agent/x', remoteBranch: 'bugfix/FM-1-x', files: ['a.txt'], message: 'fix: fm-1 mine' }), e => /Nothing was published\. Work for this ticket was already pushed/.test(e.message) && /press Complete/.test(e.message) && !!e.committed)
  assert.equal(g(origin, 'rev-parse', 'bugfix/FM-1-x'), before)
  assert.equal(fs.readFileSync(path.join(here, 'a.txt'), 'utf8'), 'mine\n')
  assert.equal(g(here, 'status', '--porcelain'), '')
})
