// "Merge develop into #6239": a question about one of the user's open PRs goes to that PR's own task, Agent Hub's code
// merges develop there (a builder only resolves conflicts), and Ship pushes the merge. In an answer chat, the user's
// message gets a rewritten reply, and "post it" sends it (askToPr, mergeDevelop, git.mergeBase, askTurnEnd).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { git, gitRepo, server, setup } from './helpers.mjs'

const now = Date.now()
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'ask', status: 'idle', started: true, createdAt: now, updatedAt: now, ...extra })
const usama = { text: '@Muhammad Sheheryar approved #6239. It now conflicts with develop in 4 files; pls merge develop in and push.', from: 'Muhammad Usama Ejaz', space: 'spaces/AAA', message: 'spaces/AAA/messages/1', thread: 'spaces/AAA/threads/1', spaceName: '[V5] Tech' }
const askTask = (id, chatId, ask, over = {}) => ({ id, kind: 'ask', chatId, status: 'running', title: id, log: [], newComments: [], commentIds: [], ask, ...over })
const { dir, data } = setup({
  chats: [chat('c-merge'), chat('c-plain'), chat('c-jira'), chat('c-pr', { kind: 'task' }), chat('c-new')],
  tasks: {
    tasks: [
      askTask('k-merge', 'c-merge', usama),
      askTask('k-plain', 'c-plain', { ...usama, text: 'Can you look at the unlink note on PR #6300?', message: 'spaces/AAA/messages/2' }),
      askTask('k-jira', 'c-jira', { text: 'can you confirm the remarks are saved?', from: 'Ameer', jira: { key: 'FM-8687', commentId: '9', fromId: 'acc-1' }, message: 'jira:9' }, { status: 'ready', result: { asks: 'question', request: 'confirm', answer: 'yes', confidence: 'high', reply: 'Yes, they are saved.', needsBuilder: false, at: now - 60e3 } }),
      askTask('k-new', 'c-new', { ...usama, text: 'pls merge develop into #6300', message: 'spaces/AAA/messages/3' }),
      { id: 'k-pr', kind: 'pr-comments', pr: 6239, branch: 'feature/FM-8687-x', onRemote: true, chatId: 'c-pr', status: 'done', title: '#6239 unlink remarks', log: [], newComments: [], commentIds: [], result: { status: 'ready', files: ['left.js'], points: [] } },
      { id: 'k-tk', kind: 'ticket', ticket: 'FM-8687', chatId: null, status: 'done', title: 'FM-8687 remarks', log: [], newComments: [], commentIds: [] }
    ],
    tickets: []
  }
})
fs.writeFileSync(path.join(data, 'prwatch.json'), JSON.stringify({ prs: {
  6239: { title: 'fix: fm-8687 #time 2h unlinking needs a reason', url: 'https://bitbucket.org/x/web-app/pull-requests/6239', branch: 'feature/FM-8687-x' },
  6300: { title: 'feat: fm-9000 #time 1h other', url: 'https://bitbucket.org/x/web-app/pull-requests/6300', branch: 'feature/FM-9000-y' }
} }))
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const gitjs = await server('git.js')
const saved = id => JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8')).tasks.find(t => t.id === id)

test('git: develop merged into a task\'s branch: up to date, clean (a merge commit, not pushed), or left open on a conflict', async () => {
  const remote = path.join(dir, 'remote.git')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', remote)
  const main = gitRepo(dir, 'main')
  git(main, 'remote', 'add', 'origin', remote)
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(main, 'b.txt'), 'b\n')
  git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'init'); git(main, 'push', '-q', 'origin', 'develop')
  git(main, 'push', '-q', 'origin', 'develop:feature/FM-1-x')
  const repo = { name: 'sandbox', path: main, remote: 'origin', baseBranch: 'develop' }
  const wt = path.join(dir, 'wt')
  git(main, 'fetch', '-q', 'origin')
  git(main, 'worktree', 'add', '-q', '-b', 'agent/m1', wt, 'origin/feature/FM-1-x')
  assert.deepEqual(await gitjs.mergeBase(wt, 'origin', 'develop', 'chore: fm-1 merge develop'), { behind: 0 })

  // develop moves on in another file: a clean merge commit, left for Ship
  fs.writeFileSync(path.join(main, 'b.txt'), 'b\nfrom develop\n')
  git(main, 'commit', '-q', '-am', 'develop moves'); git(main, 'push', '-q', 'origin', 'develop')
  const m = await gitjs.mergeBase(wt, 'origin', 'develop', 'chore: fm-1 merge develop into feature/FM-1-x')
  assert.equal(m.behind, 1)
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'chore: fm-1 merge develop into feature/FM-1-x')
  assert.equal(git(wt, 'rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 3, 'a real merge commit')
  assert.notEqual(git(main, 'ls-remote', 'origin', 'refs/heads/feature/FM-1-x').split('\t')[0].slice(0, 7), m.sha.slice(0, 7), 'not pushed yet')
  const pushed = await gitjs.commitAndPush(repo, { path: wt, branch: 'agent/m1', remoteBranch: 'feature/FM-1-x', files: [], message: 'x', committed: m.sha })
  assert.ok(pushed.pushed)

  // the same line changed on both sides: the merge stays open with the file listed
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one, the branch\n')
  git(wt, 'commit', '-q', '-am', 'branch change')
  fs.writeFileSync(path.join(main, 'a.txt'), 'one, develop\n')
  git(main, 'commit', '-q', '-am', 'develop change'); git(main, 'push', '-q', 'origin', 'develop')
  const c = await gitjs.mergeBase(wt, 'origin', 'develop', 'chore: fm-1 merge develop')
  assert.deepEqual(c, { behind: 1, conflicts: ['a.txt'] })
  assert.equal(await gitjs.merging(wt), true)
  await assert.rejects(gitjs.mergeBase(wt, 'origin', 'develop', 'x'), /already in progress/)
  // Commit & push finishes it, only once the markers are gone
  await assert.rejects(gitjs.commitAndPush(repo, { path: wt, branch: 'agent/m1', remoteBranch: 'feature/FM-1-x', files: ['a.txt'], message: 'chore: fm-1 merge develop' }), /Conflict markers are still in a\.txt/)
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one, develop, and the branch\n')
  const done = await gitjs.commitAndPush(repo, { path: wt, branch: 'agent/m1', remoteBranch: 'feature/FM-1-x', files: ['a.txt'], message: 'chore: fm-1 #time 15m merge develop, kept both' })
  assert.ok(done.pushed)
  assert.equal(await gitjs.merging(wt), false)
  assert.equal(git(wt, 'rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 3)

  // local changes the merge would overwrite: undone, and said
  fs.writeFileSync(path.join(main, 'a.txt'), 'develop again\n')
  git(main, 'commit', '-q', '-am', 'develop again'); git(main, 'push', '-q', 'origin', 'develop')
  fs.writeFileSync(path.join(wt, 'a.txt'), 'uncommitted\n')
  await assert.rejects(gitjs.mergeBase(wt, 'origin', 'develop', 'x'), /merging origin\/develop failed/)
  assert.equal(await gitjs.merging(wt), false)
})

test('the PR a question is about: the number it gives, "#6239" in the message, or the open PR of its ticket', () => {
  const t = { ask: { text: 'pls merge develop in' } }
  assert.equal(tasks.prOfAsk(t, { pr: 6239 }).branch, 'feature/FM-8687-x')
  assert.equal(tasks.prOfAsk({ ask: { text: 'look at https://bitbucket.org/x/web-app/pull-requests/6300 please' } }).id, 6300)
  assert.equal(tasks.prOfAsk(t, {}, 'FM-8687').id, 6239)
  assert.equal(tasks.prOfAsk({ ask: { text: 'what about #1234?' } }), null, 'not one of the user\'s open PRs')
})

test('Usama\'s "merge develop into #6239": the answer names the PR, and the button reopens that PR\'s own task to merge', async () => {
  const r = await tasks.onAnswer(agent.getChat('c-merge'), { asks: 'other', request: 'merge develop into #6239 and push', answer: 'It conflicts in 4 files.', confidence: 'high', reply: 'Thanks Usama, I\'ll merge develop into #6239.', needsBuilder: true, builderWhy: 'merge develop and resolve the conflicts' })
  assert.ok(!r.isError)
  agent.hooks.emit('turn_end', { chatId: 'c-merge', ok: true, text: '', stopped: false })
  let t = saved('k-merge')
  assert.deepEqual({ pr: t.result.pr.id, merge: t.result.merge }, { pr: 6239, merge: true }, 'merge read from the message when the answer leaves it out')
  const line = await tasks.askToBuilder('k-merge', { pr: 6239 })
  assert.match(line, /merges develop into PR #6239/)
  const b = saved('k-pr')
  assert.equal(b.status, 'queued')
  assert.equal(b.mergeBase, true)
  assert.match(b.followUp, /Usama Ejaz asked in Google Chat/)
  assert.match(b.log.at(-1).text, /you tapped Merge develop, so it opens again here/)
  t = saved('k-merge')
  assert.equal(t.builderTaskId, 'k-pr')
  assert.equal(t.status, 'ready', 'the reply still waits for the user')
})

test('a PR with no task yet gets a new one on its own branch; work that is not a merge has no merge step', async () => {
  await tasks.onAnswer(agent.getChat('c-new'), { asks: 'other', request: 'merge develop into #6300', answer: 'behind develop', confidence: 'high', needsBuilder: true, builderWhy: 'merge', merge: true })
  agent.hooks.emit('turn_end', { chatId: 'c-new', ok: true, text: '', stopped: false })
  await assert.rejects(tasks.askToBuilder('k-new', { pr: 1234 }), /not one of your open PRs/)
  await tasks.askToBuilder('k-new')
  const b = JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8')).tasks.find(x => x.kind === 'pr-work' && x.pr === 6300)
  assert.deepEqual({ branch: b.branch, onRemote: b.onRemote, mergeBase: b.mergeBase, status: b.status }, { branch: 'feature/FM-9000-y', onRemote: true, mergeBase: true, status: 'queued' })
  await tasks.onAnswer(agent.getChat('c-plain'), { asks: 'question', request: 'look at the note', answer: 'x', confidence: 'medium', needsBuilder: true, builderWhy: 'check it', merge: false })
  assert.equal(saved('k-plain').result.merge, false)
  assert.equal(saved('k-plain').result.pr.id, 6300)
})

test('a ticket task marked done opens again from Start builder instead of being refused', async () => {
  agent.hooks.emit('turn_end', { chatId: 'c-plain', ok: true, text: '', stopped: false })
  const line = await tasks.askToBuilder('k-plain', { ticket: 'FM-8687' })
  assert.match(line, /works on FM-8687/)
  const b = saved('k-tk')
  assert.equal(b.status, 'queued')
  assert.match(b.followUp, /Do what they ask/)
  assert.match(b.log.at(-1).text, /so it opens again here/)
})

test('in an answer chat, "post it" sends the reply on the card, and the user\'s words with send in them let the new answer go out', async () => {
  // "post it" in the chat: Agent Hub sends the reply as it is (no Jira token in tests, so it fails here, offline)
  assert.equal(await tasks.command('c-jira', 'just post the msg'), true)
  assert.match(saved('k-jira').log.at(-1).text, /Sending the reply failed/)
  assert.equal(tasks.parseCommand('post it'), null, 'not a command in a builder\'s chat')
  // a message with more in it goes to the answer agent; its new answer with send: true goes out on those words
  tasks.youWrote('c-jira', 'it is fixed now, just post the msg')
  const t = saved('k-jira')
  assert.ok(t.followUpAt && /post the msg/.test(t.followUpText))
  const before = saved('k-jira').log.length
  await tasks.onAnswer(agent.getChat('c-jira'), { asks: 'question', request: 'confirm', answer: 'yes', confidence: 'high', reply: 'Fixed now: the remarks are saved.', needsBuilder: false, send: true })
  agent.hooks.emit('turn_end', { chatId: 'c-jira', ok: true, text: '', stopped: false })
  await new Promise(resolve => setTimeout(resolve, 50))
  const after = saved('k-jira')
  assert.equal(after.result.reply, 'Fixed now: the remarks are saved.')
  assert.ok(after.log.slice(before).some(l => /Sending the reply failed/.test(l.text)), 'it tried to send the new reply')
  // send without the user asking in their words: nothing goes out
  tasks.youWrote('c-jira', 'make it shorter')
  const n = saved('k-jira').log.length
  await tasks.onAnswer(agent.getChat('c-jira'), { asks: 'question', request: 'confirm', answer: 'yes', confidence: 'high', reply: 'Saved.', needsBuilder: false, send: true })
  agent.hooks.emit('turn_end', { chatId: 'c-jira', ok: true, text: '', stopped: false })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(!saved('k-jira').log.slice(n).some(l => /Sending the reply/.test(l.text)))
})
