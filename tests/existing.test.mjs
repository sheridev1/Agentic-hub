// A ticket that is built already does not get a second builder: found by PR, by commits on a branch with another name,
// on develop, or by its Jira status.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { git, gitRepo, server, setup } from './helpers.mjs'

const { dir } = setup({ chats: [], tasks: { tasks: [], tickets: [] } })
const work = gitRepo(dir, 'work')
git(dir, 'init', '-q', '--bare', '-b', 'develop', path.join(dir, 'origin.git'))
git(work, 'remote', 'add', 'origin', path.join(dir, 'origin.git'))
const commit = m => { fs.appendFileSync(path.join(work, 'a.txt'), `${m}\n`); git(work, 'add', '.'); git(work, 'commit', '-qm', m) }
const branch = (name, from, ...messages) => { git(work, 'checkout', '-q', '-b', name, from); messages.forEach(commit); git(work, 'push', '-q', 'origin', name) }
commit('base'); commit('fix: fm-30 merged one'); git(work, 'push', '-q', 'origin', 'develop')
branch('feature/FM-10-drawer', 'develop', 'feat: fm-10 the drawer', 'feat: fm-20 a zone from the map')
branch('bugfix/FM-40-own', 'develop', 'fix: fm-40 first part')
branch('bugfix/FM-50-stacked', 'bugfix/FM-40-own', 'fix: fm-50 on top\n\nstacked on FM-60')
const repo = { name: 'work', path: work, remote: 'origin', baseBranch: 'develop' }
const pr = (id, title, b, state = 'OPEN') => ({ id, title, state, source: { branch: { name: b } }, links: { html: { href: `https://x/${id}` } } })
const all = [pr(1, 'Feature/FM-10 drawer', 'feature/FM-10-drawer'), pr(2, 'fix: fm-200 other', 'bugfix/FM-200-x'), pr(3, 'fix: fm-30 merged one', 'bugfix/FM-30-x', 'MERGED'), pr(4, 'feat: fm-70 dropped', 'feature/FM-70-x', 'DECLINED')]
const connect = async () => ({
  pullRequestsNaming: async k => all.filter(p => `${p.title} ${p.source.branch.name}`.toLowerCase().includes(k.toLowerCase())),
  pullRequestsFrom: async b => all.filter(p => p.source.branch.name === b)
})
const { findExisting, describe } = await server('existing.js')
const tasks = await server('tasks.js')
const lines = async (key, o = {}, status = 'To Do') => describe(await findExisting(repo, { key, status }, { connect }), o)

test('built in the PR of another ticket: the PR and the commits are named', async () => {
  const l = await lines('FM-20')
  assert.match(l[0], /^PR #1 "Feature\/FM-10 drawer" is open/)
  assert.match(l[1], /^1 commit for FM-20 on feature\/FM-10-drawer, latest: .*a zone from the map/)
})
test('a longer number is not this ticket, and a mention only in a commit text does not count', async () => {
  assert.deepEqual(await lines('FM-2', { auto: true }), [])
  assert.deepEqual(await lines('FM-60', { auto: true }), [])
})
test('merged work is found, once', async () => {
  const l = await lines('FM-30')
  assert.equal(l.length, 1)
  assert.match(l[0], /^PR #3 .* is merged/)
})
test('a declined PR is not existing work', async () => {
  assert.deepEqual(await lines('FM-70', { auto: true }), [])
})
test('its own branch without a PR holds only a ticket that starts by itself; a branch stacked on it is not named', async () => {
  assert.deepEqual(await lines('FM-40'), [])
  const l = await lines('FM-40', { auto: true })
  assert.equal(l.length, 1)
  assert.match(l[0], /on bugfix\/FM-40-own/)
})
test('a Jira status past development holds a ticket that starts by itself', async () => {
  assert.deepEqual(await lines('FM-99', { auto: true }, 'Preview Testing'), ['Jira says Preview Testing'])
  assert.deepEqual(await lines('FM-99', { auto: true }, 'In Progress'), [])
})
test('Bitbucket or the remote out of reach: said, and git still answers', async () => {
  const f = await findExisting({ ...repo }, { key: 'FM-20' }, { connect: async () => { throw new Error('down') } })
  assert.deepEqual(f.unchecked, ['Bitbucket'])
  assert.equal(f.elsewhere[0].branch, 'feature/FM-10-drawer')
})
test('the task is held with what was found; Start anyway goes past it, and investigating is not held', async () => {
  const t = { id: 'k-1', kind: 'ticket', ticket: 'FM-20', ticketInfo: {}, mode: 'build', status: 'running', log: [] }
  const deps = { connect, repo }
  assert.equal(await tasks.holdIfBuilt(t, deps), true)
  assert.equal(t.status, 'offered')
  assert.match(t.note, /^Not started: this ticket may already be done\. PR #1/)
  assert.deepEqual(t.found.prs, [{ id: 1, url: 'https://x/1' }])
  Object.assign(t, { status: 'running', foundOk: true })
  assert.equal(await tasks.holdIfBuilt(t, deps), false)
  assert.equal(t.status, 'running')
  assert.equal(await tasks.holdIfBuilt({ ...t, foundOk: false, mode: 'investigate' }, deps), false)
  assert.equal(await tasks.holdIfBuilt({ ...t, foundOk: false, ticket: 'FM-77' }, deps), false)
})
