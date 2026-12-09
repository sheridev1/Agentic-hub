// Ready to merge on the task card (approvals, change requests, the pipeline, nothing of the task waiting) and the
// Jira move a task suggests, matched by the status it leads to in the team's workflow.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const task = (id, pr, over = {}) => ({ id, kind: 'pr-comments', pr, branch: `feature/FM-${pr}-x`, title: `#${pr} FM-${pr} x`, status: 'ready', commentIds: [], newComments: [], log: [], result: { files: ['a.js'], committed: 'abc1234', replies: [{ id: 'r1', text: 'ok', postedAt: 1 }] }, ...over })
const { data } = setup({
  tasks: {
    tasks: [
      task('k-ok', 6001),
      task('k-changes', 6002),
      task('k-pipe', 6003),
      task('k-reply', 6004, { result: { files: [], replies: [{ id: 'r1', text: 'Fixed in {commit}' }] } }),
      task('k-merged', 6005, { prState: 'MERGED', status: 'done' }),
      { id: 'k-ticket', kind: 'ticket', ticket: 'FM-9000', status: 'running', commentIds: [], newComments: [], log: [], title: 'FM-9000 y' }
    ],
    tickets: []
  }
})
const approved = { u1: { name: 'Emmad Ahmad', state: 'approved' } }
fs.writeFileSync(path.join(data, 'prwatch.json'), JSON.stringify({ prs: {
  6001: { reviews: approved },
  6002: { reviews: { ...approved, u2: { name: 'Usama', state: 'changes_requested' } } },
  6003: { reviews: approved },
  6004: { reviews: approved }
} }))
fs.writeFileSync(path.join(data, 'pipewatch.json'), JSON.stringify({ prs: {
  6001: { state: 'SUCCESSFUL', pipelineUrl: 'https://x/1' },
  6002: { state: 'SUCCESSFUL' },
  6003: { state: 'INPROGRESS' },
  6004: { state: 'SUCCESSFUL' }
} }))
const tasks = await server('tasks.js')
const get = id => tasks.status().tasks.find(t => t.id === id)

test('approved, pipeline passed and nothing waiting: ready to merge', () => {
  const m = get('k-ok').merge
  assert.equal(m.ready, true)
  assert.deepEqual(m.approvals, ['Emmad Ahmad'])
})

test('what keeps a PR from being ready is named', () => {
  assert.deepEqual(get('k-changes').merge.missing, ['changes requested by Usama'])
  assert.deepEqual(get('k-pipe').merge.missing, ['pipeline inprogress'])
  assert.deepEqual(get('k-reply').merge.missing, ['replies not posted'])
  assert.equal(get('k-merged').merge, null, 'a merged PR shows no merge line')
  assert.equal(get('k-ticket').merge, null, 'no PR, no merge line')
})

test('the ticket comes from the task, or its branch or title', () => {
  assert.equal(get('k-ok').ticketKey, 'FM-6001')
  assert.equal(get('k-ticket').ticketKey, 'FM-9000')
  assert.equal(tasks.ticketOf({ branch: 'bugfix/fm-7688-arrow-keys' }), 'FM-7688')
  assert.equal(tasks.ticketOf({ title: 'no ticket here' }), '')
})

// the moves the team's workflow allows (read from Jira for FM-8559, In Progress, and FM-8539, Ready for Dev Merge)
const fromInProgress = [{ id: '11', name: 'Start work', to: 'In Progress' }, { id: '21', name: 'Code Review', to: 'Preview Testing' }, { id: '31', name: 'Merged to Dev', to: 'Develop Testing' }, { id: '41', name: 'Completed', to: 'Completed' }]
const fromDevMerge = [{ id: '11', name: 'Start work', to: 'In Progress' }, { id: '51', name: 'Merge to develop', to: 'Develop Testing' }]

test('after the merge into develop: move to Develop Testing', () => {
  assert.equal(tasks.suggestMove({ pr: 1, prState: 'MERGED' }, 'Ready for Dev Merge', fromDevMerge)?.name, 'Merge to develop')
  assert.equal(tasks.suggestMove({ pr: 1, prState: 'MERGED' }, 'In Progress', fromInProgress)?.name, 'Merged to Dev')
  assert.equal(tasks.suggestMove({ pr: 1, prState: 'MERGED' }, 'Develop Testing', []), null, 'already there')
})

test('with the PR up and the ticket in progress: Code Review, to Preview Testing', () => {
  const s = tasks.suggestMove({ pr: 1 }, 'In Progress', fromInProgress)
  assert.equal(s.to, 'Preview Testing')
  assert.match(s.why, /PR is up/)
  assert.equal(tasks.suggestMove({ pr: 1 }, 'Ready for Dev Merge', fromDevMerge), null, 'past review: nothing to suggest')
})

test('a builder on a ticket still in To Do: Start work', () => {
  assert.equal(tasks.suggestMove({ kind: 'ticket', status: 'running' }, 'To Do', fromInProgress)?.to, 'In Progress')
  assert.equal(tasks.suggestMove({ kind: 'ticket', status: 'offered' }, 'To Do', fromInProgress), null, 'not before Start')
  assert.equal(tasks.suggestMove({ kind: 'ticket', status: 'running', mode: 'investigate' }, 'To Do', fromInProgress), null, 'investigating changes nothing')
})

test('a move the workflow does not allow from here is not suggested', () => {
  assert.equal(tasks.suggestMove({ pr: 1 }, 'In Progress', fromDevMerge), null)
})

test('without a Jira token, nothing is read or moved', async () => {
  await assert.rejects(tasks.jiraStatus('k-ok'), /No Jira token/)
  await assert.rejects(tasks.jiraMove('k-ok', '21'), /No Jira token/)
})
