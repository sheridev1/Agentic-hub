// Jira changes Agent Hub makes by itself, as the user: a task's ticket moving along the workflow, and a builder's
// jira_move / jira_log_time. Only the task's own ticket, only one assigned to the user, never time a commit logs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const { data } = setup()
const { config } = await server('config.js')
const tasks = await server('tasks.js')
const me = config.jira.accountId

// a fake Jira: who the token is, each ticket's status and assignee, the moves its workflow allows, and what was written
const jira = {
  owner: me,
  issues: {
    'FM-1': { status: 'Backlog', assignee: me },
    'FM-2': { status: 'In Progress', assignee: me },
    'FM-3': { status: 'Backlog', assignee: 'someone-else' }
  },
  moves: {
    Backlog: [{ id: '11', name: 'Start', to: { name: 'In Progress' } }, { id: '12', name: 'To staging', to: { name: 'Staging Testing' } }],
    'In Progress': [{ id: '21', name: 'Review', to: { name: 'Preview Testing' } }]
  },
  written: []
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  const p = u.pathname.replace(/^.*\/rest\/api\/3/, '')
  const body = init.body ? JSON.parse(init.body) : null
  if (p === '/myself') return Response.json({ accountId: jira.owner, displayName: jira.owner === me ? 'Me' : 'Other Person' })
  let m = p.match(/^\/issue\/([^/]+)$/)
  if (m) {
    const i = jira.issues[m[1]]
    return Response.json({ key: m[1], fields: { status: { name: i.status }, assignee: { accountId: i.assignee, displayName: i.assignee === me ? 'Me' : 'Someone Else' } } })
  }
  m = p.match(/^\/issue\/([^/]+)\/transitions$/)
  if (m && init.method === 'POST') {
    jira.written.push(['move', m[1], body.transition.id])
    const to = Object.values(jira.moves).flat().find(x => x.id === body.transition.id).to.name
    jira.issues[m[1]].status = to
    return new Response(null, { status: 204 })
  }
  if (m) return Response.json({ transitions: (jira.moves[jira.issues[m[1]].status] || []).map(x => ({ ...x, to: { ...x.to, statusCategory: { key: 'indeterminate' } } })) })
  m = p.match(/^\/issue\/([^/]+)\/worklog$/)
  if (m) { jira.written.push(['worklog', m[1], body.timeSpent]); return Response.json({ id: '900' }) }
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })
const task = (ticket, over = {}) => ({ id: `k-${ticket}`, kind: 'ticket', ticket, title: `${ticket} x`, status: 'ready', log: [], commentIds: [], newComments: [], ...over })
const audit = () => fs.readFileSync(path.join(data, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))

test('nothing is changed when the Jira token belongs to someone else', async () => {
  jira.owner = 'someone-else'
  await assert.rejects(tasks.builderMove(task('FM-1'), 'Staging Testing'), /belongs to Other Person, not you/)
  jira.owner = me
  assert.deepEqual(jira.written, [])
})

test('a builder moves its own ticket to a status its workflow allows, under the user\'s name', async () => {
  const t = task('FM-1')
  assert.match(await tasks.builderMove(t, 'staging testing', 'the POIs are created'), /Moved FM-1 from Backlog to Staging Testing in Jira: the POIs are created/)
  assert.deepEqual(jira.written.at(-1), ['move', 'FM-1', '12'])
  assert.deepEqual(t.jiraMoves.map(x => [x.from, x.to, x.auto]), [['Backlog', 'Staging Testing', true]])
  assert.equal(audit().at(-1).decision, 'auto')
  assert.equal(await tasks.builderMove(t, 'Staging Testing'), 'FM-1 is already in Staging Testing.')
})

test('a move the workflow does not allow, or on someone else\'s ticket, is refused with the reason', async () => {
  await assert.rejects(tasks.builderMove(task('FM-2'), 'Released'), /FM-2 is in In Progress, and its workflow allows only: Preview Testing/)
  await assert.rejects(tasks.builderMove(task('FM-3'), 'In Progress'), /assigned to Someone Else, not you/)
  await assert.rejects(tasks.builderLogTime(task('FM-3'), { timeSpent: '1h', comment: 'x' }), /assigned to Someone Else/)
})

test('a builder logs its time once, as the user; bad amounts, a second log and committed #time are refused', async () => {
  const t = task('FM-2')
  assert.match(await tasks.builderLogTime(t, { timeSpent: '1h 30m', comment: 'created the POIs' }), /Logged 1h 30m on FM-2 in Jira under your name/)
  assert.deepEqual(jira.written.at(-1), ['worklog', 'FM-2', '1h 30m'])
  await assert.rejects(tasks.builderLogTime(t, { timeSpent: '20m', comment: 'again' }), /was logged on this task/)
  await assert.rejects(tasks.builderLogTime(task('FM-2'), { timeSpent: '9h', comment: 'x' }), /At most 8h/)
  await assert.rejects(tasks.builderLogTime(task('FM-2'), { timeSpent: 'an hour', comment: 'x' }), /must look like/)
  await assert.rejects(tasks.builderLogTime(task('FM-2', { result: { commitMessage: 'fix: fm-2 #time 2h x' } }), { timeSpent: '2h', comment: 'x' }), /count the time twice/)
  assert.equal(jira.written.filter(w => w[0] === 'worklog').length, 1)
})

test('a ticket moves along by itself when its task gets there, and a failure never throws', async () => {
  jira.issues['FM-2'].status = 'In Progress'
  const t = task('FM-2', { pr: 77 })
  assert.match(await tasks.autoMove(t), /Moved FM-2 from In Progress to Preview Testing in Jira: the PR is up for review/)
  assert.equal(await tasks.autoMove(t), null, 'already there: no second move')
  assert.equal(await tasks.autoMove(task('FM-3', { pr: 78 })), null, 'not the user\'s ticket: logged, not thrown')
})
