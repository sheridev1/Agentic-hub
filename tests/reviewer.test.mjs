// code-review's reviewers (agent.js): Sonnet for a normal diff, Opus for a big one or one that touches sensitive files,
// decided while code-review is the latest thing that started in the chat.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { git, server, setup } from './helpers.mjs'

// a worktree with a big uncommitted change: 9 files
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-reviewer-'))
const wt = path.join(tmp, 'wt')
git(tmp, 'init', '-q', '-b', 'develop', wt)
git(wt, 'config', 'user.email', 'test@example.com'); git(wt, 'config', 'user.name', 'test')
fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'init')
for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(wt, `f${i}.js`), 'x\n')
const now = Date.now()
setup({
  chats: [{ id: 'c-big', title: 'task', repo: 'web-app', cwd: wt, worktree: true, kind: 'task', status: 'running', started: true, createdAt: now, updatedAt: now, codeChangedAt: now - 120e3, reviewedAt: now - 60e3, qaAt: 0 }],
  tasks: { tasks: [{ id: 'k-big', kind: 'ticket', ticket: 'FM-1', chatId: 'c-big', worktree: wt, status: 'running', log: [], commentIds: [], newComments: [], title: 'FM-1 x' }], tickets: [] }
})
const agent = await server('agent.js')
const tasks = await server('tasks.js') // registers the task kind (reviewerModels)

test('a normal change keeps Sonnet; a big one, or sensitive files, get Opus', () => {
  const pick = (files, lines) => agent.pickReviewer({ files, lines }, 'sonnet')
  const few = ['src/frontend/a.vue', 'src/frontend/b.js', 'src/modules/report/list.js']
  assert.deepEqual(pick(few, 40), { model: 'sonnet', why: 'a normal change: 3 files, 40 changed lines' })
  assert.equal(pick(Array.from({ length: 8 }, (_, i) => `src/x${i}.js`), 20).model, 'opus', '8 files')
  assert.match(pick(few, 300).why, /a big change: 3 files, 300 changed lines/)
  for (const f of ['src/modules/auth/login.js', 'db/migrations/2026_12_add.sql', 'src/frontend/settings/permissions.vue', 'src/lib/crypto.js', 'src/modules/user/oauth_callback.js', 'src/modules/billing/invoice.js', 'src/modules/api/tokens.js']) {
    const p = pick(['src/frontend/a.vue', f], 12)
    assert.equal(p.model, 'opus', f)
    assert.match(p.why, /sensitive files: /)
  }
  for (const f of ['src/modules/report/author_name.js', 'src/frontend/rolesTable.vue', 'src/modules/trips/sessionize.js', 'src/frontend/loginBanner.png']) assert.equal(pick([f], 12).model, 'sonnet', `not sensitive: ${f}`)
})

test('the choice applies only while code-review is the latest thing that started, within the hour', () => {
  const now = Date.now()
  assert.equal(agent.inReview({ reviewedAt: now - 60e3, codeChangedAt: now - 120e3, qaAt: 0 }, now), true)
  assert.equal(agent.inReview({ reviewedAt: now - 60e3, codeChangedAt: now - 30e3 }, now), false, 'code changed after the review started')
  assert.equal(agent.inReview({ reviewedAt: now - 60e3, qaAt: now - 30e3 }, now), false, 'QA started after it')
  assert.equal(agent.inReview({ reviewedAt: now - 2 * 3600e3 }, now), false, 'an old review')
  assert.equal(agent.inReview({}, now), false)
})

test('in a task under review, a reviewer sub-agent on a big diff runs on Opus; QA keeps Sonnet; the task says why', async () => {
  const call = input => agent.guardForTests('c-big', { tool_name: 'Agent', tool_input: input, tool_use_id: `u${Math.random()}` })
  const r = await call({ subagent_type: 'general-purpose', description: 'review', prompt: 'review the diff' })
  assert.equal(r.hookSpecificOutput?.updatedInput?.model, 'opus')
  const t = tasks.status().tasks.find(x => x.id === 'k-big')
  assert.match(t.log.at(-1).text, /code-review by Opus: a big change: 9 files/)
  await call({ subagent_type: 'general-purpose', description: 'review 2', prompt: 'another reviewer' })
  assert.equal(tasks.status().tasks.find(x => x.id === 'k-big').log.filter(l => /code-review by/.test(l.text)).length, 1, 'decided once per review round')
  const qa = await call({ subagent_type: 'qa', description: 'qa', prompt: 'test it' })
  assert.equal(qa.hookSpecificOutput?.updatedInput?.model, 'sonnet', 'QA keeps its model')
})
