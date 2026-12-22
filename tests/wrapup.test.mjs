// The end of day's Update (brain/index.js updateWrapUp): the wrap-up is written again from Jira and the task chats as
// they are now, because Jira is the truth for a ticket's status; a PPL end of day already posted is not posted again.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const today = new Date().toLocaleDateString('en-CA')
const started = Date.now() - 8 * 36e5
const { data } = setup({
  tasks: { tasks: [{ id: 'k-1', kind: 'ticket', ticket: 'FM-8624', title: 'FM-8624 National Paints reports', status: 'ready', createdAt: started, log: [], commentIds: [], newComments: [], result: { summary: 'The enable script is ready, checked read-only on prod, not applied yet.' } }], tickets: [] }
})
const day = (over = {}) => ({ id: today, prevId: null, startedAt: started, trigger: 'manual', stage: 'wrapped', facts: [], plan: { summary: 'x' }, tasks: [], drafts: [], state: { now: '', next: [], waiting: [] }, journal: [], go: 0, brainChatId: 'c-brain', ...over })
fs.writeFileSync(path.join(data, 'brain', 'state.json'), JSON.stringify({ enabled: true, dayId: today }))
fs.writeFileSync(path.join(data, 'brain', `day-${today}.json`), JSON.stringify(day({ wrapup: { done: [], inProgress: ['FM-8624: the enable script is ready, not applied yet'], blocked: [], promises: [], tomorrow: [], at: started + 7 * 36e5 } })))

const searches = []
globalThis.fetch = async url => {
  const u = new URL(url)
  if (u.pathname.endsWith('/search/jql')) {
    searches.push(u.searchParams.get('jql'))
    return Response.json({ issues: [{ key: 'FM-8624', fields: { summary: 'National Paints reports', status: { name: 'Completed' } } }] })
  }
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })
const { config } = await server('config.js')
const brain = await server('brain/index.js')

test('the wrap-up is written from the task chats and from Jira as it is now, which is the truth for a ticket', async () => {
  const facts = await brain.wrapFactsForTests()
  assert.match(facts, /FM-8624 National Paints reports: ready \(The enable script is ready, checked read-only on prod, not applied yet\.\)/)
  assert.match(facts, /- FM-8624 National Paints reports: Completed/)
  assert.match(facts, /Jira is the truth for a ticket's status/)
  assert.equal(searches.at(-1), `assignee = "${config.jira.accountId}" AND updated >= "${new Date(started).toLocaleDateString('en-CA')}" ORDER BY updated DESC`, "from the day's start")
})

test('Update needs a wrap-up to update, and waits while the Brain is busy with the day', async () => {
  const st = brain.status()
  assert.equal(st.day.stage, 'wrapped')
  assert.ok(st.day.wrapup.inProgress.length)
  assert.equal(st.day.updatingAt, 0)
  // c-brain is not a chat here: the update gets as far as sending, after its checks, and is refused there
  await assert.rejects(brain.updateWrapUp(), /Chat not found|not found|no longer exists/i)
})
