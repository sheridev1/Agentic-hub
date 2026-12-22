// The Jira mention watcher (server/mentions.js): a comment that mentions the user, on any ticket, becomes a question
// for the answer agent, which says what they ask for; the reply goes back on the ticket on the user's tap.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const t0 = Date.now()
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'ask', status: 'idle', started: true, createdAt: t0, updatedAt: t0, ...extra })
const jiraAsk = (id, chatId, over = {}) => ({
  id, kind: 'ask', chatId, status: 'running', title: `Muhammad Hanzla on FM-2: ${id}`, log: [], newComments: [], commentIds: [],
  ask: { text: 'Hi @Muhammad Sheheryar please add a CSV export to the trips report', from: 'Muhammad Hanzla', url: 'https://x/browse/FM-2?focusedCommentId=9', message: `jira:${id}`, jira: { key: 'FM-2', commentId: '9', summary: 'Trips report', yours: false, assignee: 'Haseeb Ahmad', fromId: 'hanzla' } },
  ...over
})
const { data } = setup({
  chats: [chat('c-jira')],
  tasks: {
    tasks: [
      jiraAsk('k-jira', 'c-jira'),
      jiraAsk('k-reply', null, { status: 'ready', result: { asks: 'feature', request: 'a CSV export of the trips report', answer: 'No export exists today.', reply: 'Thanks, I\'ll look at where it fits.', confidence: 'high', needsBuilder: false } })
    ],
    tickets: []
  }
})
const { config } = await server('config.js')
const mentions = await server('mentions.js')
const tasks = await server('tasks.js')
const agent = await server('agent.js')
const me = config.jira.accountId
const get = id => tasks.status().tasks.find(t => t.id === id)
const iso = ms => new Date(ms).toISOString()

const adf = (...parts) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: parts.map(p => typeof p === 'string' ? { type: 'text', text: p } : { type: 'mention', attrs: { id: p.id, text: `@${p.name}` } }) }] })
const comment = (id, at, author, body, over = {}) => ({ id: String(id), created: iso(at), updated: iso(at), author, body, ...over })
const hanzla = { accountId: 'hanzla', displayName: 'Muhammad Hanzla', accountType: 'atlassian' }
const issue = (key, comments, assignee = { accountId: 'haseeb', displayName: 'Haseeb Ahmad' }) => ({ key, fields: { summary: `${key} summary`, status: { name: 'In Progress' }, issuetype: { name: 'Bug' }, priority: { name: 'High' }, assignee, comment: { comments, total: comments.length } } })

test('a real mention of the user in a new comment by a person counts, on any ticket; nothing else does', () => {
  const nested = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: me } }] }] }] }] }
  assert.ok(mentions.mentions(nested, me))
  const now = t0
  const issues = [
    issue('FM-1', [
      comment(1, now - 60e3, hanzla, adf('Hi ', { id: me, name: 'Muhammad Sheheryar' }, ' why does the report show 0?')),
      comment(2, now - 60e3, hanzla, adf('Hi @Muhammad Sheheryar typed, not a mention')),
      comment(3, now - 60e3, { accountId: me, displayName: 'Me' }, adf({ id: me, name: 'me' }, ' my own')),
      comment(4, now - 60e3, { accountId: 'auto', displayName: 'Automation for Jira', accountType: 'app' }, adf({ id: me, name: 'me' })),
      comment(5, now - 60 * 60e3, hanzla, adf({ id: me, name: 'me' }, ' old')),
      comment(6, now - 60 * 60e3, hanzla, adf({ id: me, name: 'me' }, ' edited to add me'), { updated: iso(now - 30e3) }),
      comment(7, now - 60e3, hanzla, adf({ id: 'someone', name: 'Someone' }, ' not me')),
      comment(8, now - 60e3, hanzla, adf({ id: me, name: 'me' }, ' seen'))
    ]),
    issue('FM-2', [comment(9, now - 120e3, hanzla, adf({ id: me, name: 'Muhammad Sheheryar' }, ' please add a CSV export'))], { accountId: me, displayName: 'Me' })
  ]
  const found = mentions.findMentions(issues, { me, since: now - 10 * 60e3, seen: new Set(['8']), site: 'https://x' })
  assert.deepEqual(found.map(m => m.commentId), ['6', '9', '1'], 'oldest first, by when the comment was written')
  assert.equal(found.find(m => m.commentId === '1').gist, 'Hi why does the report show 0?', 'the title leaves out the mention of the user')
  const first = found.find(m => m.commentId === '1')
  assert.deepEqual([first.key, first.from, first.fromId, first.yours, first.assignee, first.url], ['FM-1', 'Muhammad Hanzla', 'hanzla', false, 'Haseeb Ahmad', 'https://x/browse/FM-1?focusedCommentId=1'])
  assert.match(first.text, /why does the report show 0\?/)
  assert.equal(found.find(m => m.commentId === '9').yours, true)
})

// a fake Jira for the watcher and the reply
const site = { issues: [], posted: [], searches: [] }
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  const p = u.pathname.replace(/^.*\/rest\/api\/3/, '')
  if (p === '/myself') return Response.json({ accountId: me, displayName: 'Me' })
  if (p === '/search/jql') { site.searches.push(u.searchParams.get('jql')); return Response.json({ issues: site.issues }) }
  const m = p.match(/^\/issue\/([^/]+)\/comment$/)
  if (m && init.method === 'POST') { site.posted.push({ key: m[1], body: JSON.parse(init.body).body }); return Response.json({ id: '555' }) }
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })

test('a check turns each new mention into a question once, and remembers where it got to', async () => {
  site.issues = [issue('FM-6679', [comment(41, Date.now() - 60e3, hanzla, adf({ id: me, name: 'Muhammad Sheheryar' }, ' can you look at why the trip report is empty for Nov?'))])]
  const got = []
  await mentions.check({ onMention: m => got.push(tasks.fromMention(m)) })
  assert.match(site.searches.at(-1), /^updated >= -\d+m ORDER BY updated DESC$/)
  assert.equal(got.length, 1)
  const t = got[0]
  assert.equal(t.kind, 'ask')
  assert.equal(t.status, 'queued')
  assert.equal(t.title, 'Muhammad Hanzla on FM-6679: can you look at why the trip report is empty for Nov?'.slice(0, 90))
  assert.deepEqual([t.ask.from, t.ask.jira.key, t.ask.jira.yours, t.ask.jira.assignee, t.ask.jira.fromId], ['Muhammad Hanzla', 'FM-6679', false, 'Haseeb Ahmad', 'hanzla'])
  assert.match(t.log[0].text, /Muhammad Hanzla mentioned you in a comment on FM-6679 in Jira/)
  await mentions.check({ onMention: m => got.push(tasks.fromMention(m)), now: Date.now() + 5 * 60e3 })
  assert.equal(got.length, 1, 'the same comment is not counted twice')
  assert.equal(mentions.status().found, 1)
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'mentions.json'), 'utf8')).seen.includes('41'))
})

test('for a Jira mention the answer must say what they ask for, and the ticket is the one they commented on', async () => {
  const c = agent.getChat('c-jira')
  let r = await tasks.onAnswer(c, { answer: 'x', confidence: 'high', needsBuilder: false })
  assert.ok(r.isError && /question, an issue, a feature or other/.test(r.content[0].text))
  r = await tasks.onAnswer(c, { asks: 'feature', request: 'a CSV export of the trips report', answer: 'There is no export; trips_report.js builds the table.', reply: 'Thanks, I\'ll check where it fits.', confidence: 'high', needsBuilder: true, builderWhy: 'new code', builderMode: 'build' })
  assert.ok(!r.isError)
  agent.hooks.emit('turn_end', { chatId: 'c-jira', ok: true, text: '', stopped: false })
  const t = get('k-jira')
  assert.equal(t.status, 'ready')
  assert.deepEqual([t.result.asks, t.result.request, t.result.ticket], ['feature', 'a CSV export of the trips report', 'FM-2'])
})

test('the reply goes on the ticket, as a real mention of the person who asked, only on the user\'s tap', async () => {
  const line = await tasks.sendAskReply('k-reply', {})
  assert.equal(line, 'Replied to Muhammad Hanzla on FM-2 in Jira')
  const sent = site.posted.at(-1)
  assert.equal(sent.key, 'FM-2')
  const nodes = sent.body.content[0].content
  assert.deepEqual(nodes[0], { type: 'mention', attrs: { id: 'hanzla', text: '@Muhammad Hanzla', accessLevel: '' } })
  assert.match(nodes.map(n => n.text || '').join(''), /Thanks, I'll look at where it fits\./)
  const t = get('k-reply')
  assert.equal(t.status, 'done')
  assert.match(t.ask.replyUrl, /FM-2\?focusedCommentId=555$/)
  const audit = fs.readFileSync(path.join(data, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.deepEqual([audit.tool, audit.decision], ['Reply in Jira (you)', 'user-send'])
  await assert.rejects(tasks.sendAskReply('k-reply', {}), /already sent/)
  assert.equal(site.posted.length, 1)
})
