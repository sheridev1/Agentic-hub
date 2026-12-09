// A chat whose worktree was removed (the Brain's clean-up, or after its PR closed) comes back on its own branch when it
// is needed, instead of the SDK failing with "native binary ... failed to launch" in a folder that is gone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-folder-'))
const repoPath = path.join(tmp, 'repo')
git(tmp, 'init', '-q', '-b', 'develop', repoPath)
git(repoPath, 'config', 'user.email', 'test@example.com'); git(repoPath, 'config', 'user.name', 'test')
fs.writeFileSync(path.join(repoPath, 'a.txt'), 'one\n')
git(repoPath, 'add', '.'); git(repoPath, 'commit', '-q', '-m', 'init')
git(repoPath, 'branch', 'agent/aaaaaaaa')

const now = Date.now()
const chat = (id, cwd, extra = {}) => ({ id, title: id, repo: 'web-app', cwd, worktree: true, ownsWorktree: true, kind: 'task', status: 'idle', started: true, createdAt: now, updatedAt: now, ...extra })
setup({
  config: { repos: [{ name: 'web-app', path: repoPath, remote: 'origin', baseBranch: 'develop' }] },
  chats: [
    chat('aaaaaaaa-0000-4000-8000-000000000000', path.join(tmp, 'wt-a'), { worktreeRemoved: 1 }),
    chat('bbbbbbbb-0000-4000-8000-000000000000', path.join(tmp, 'wt-b')),
    chat('cccccccc-0000-4000-8000-000000000000', path.join(tmp, 'wt-c'), { ownsWorktree: false }),
    chat('dddddddd-0000-4000-8000-000000000000', repoPath)
  ]
})
const agent = await server('agent.js')

test('a removed worktree comes back at the same path on the chat\'s own branch', async () => {
  const id = 'aaaaaaaa-0000-4000-8000-000000000000'
  assert.equal(await agent.ensureFolder(id), 'agent/aaaaaaaa')
  assert.equal(fs.readFileSync(path.join(tmp, 'wt-a', 'a.txt'), 'utf8').trim(), 'one')
  assert.equal(agent.getChat(id).worktreeRemoved, undefined, 'writable again')
  assert.equal(await agent.ensureFolder(id), '', 'already there')
})

test('without its branch, or for a folder it never owned, it says why instead', async () => {
  await assert.rejects(agent.ensureFolder('bbbbbbbb-0000-4000-8000-000000000000'), /branch agent\/bbbbbbbb is gone/)
  await assert.rejects(agent.ensureFolder('cccccccc-0000-4000-8000-000000000000'), /not this chat's own worktree/)
  assert.equal(await agent.ensureFolder('dddddddd-0000-4000-8000-000000000000'), '')
  assert.throws(() => agent.send('bbbbbbbb-0000-4000-8000-000000000000', 'hi'), /folder .* is gone/)
})
