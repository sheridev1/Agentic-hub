// The poster (server/poster.js): a builder's Jira comment, checked and posted as the user exactly as written, with
// real mentions. The code refuses on its own what must not go out, whatever the poster agent decides.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const { data } = setup()
const { config } = await server('config.js')
const jira = await server('jira.js')
const poster = await server('poster.js')
const tasks = await server('tasks.js')
const me = config.jira.accountId

// a fake Jira: the token's owner, two tickets, the people in the site, and what was written
const site = {
  issues: { 'FM-1': { assignee: me, reporter: 'hanzla' }, 'FM-3': { assignee: 'someone-else' } },
  people: [
    { accountId: 'hanzla', displayName: 'Muhammad Hanzla', accountType: 'atlassian', active: true },
    { accountId: 'hanzla2', displayName: 'Hanzla Khan', accountType: 'atlassian', active: true },
    { accountId: 'bot', displayName: 'Hanzla Bot', accountType: 'app', active: true }
  ],
  comments: []
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  const p = u.pathname.replace(/^.*\/rest\/api\/3/, '')
  if (p === '/myself') return Response.json({ accountId: me, displayName: 'Me' })
  // like the user's token: the site-wide search finds nobody; the people assignable on the issue are found
  if (p === '/user/search') return Response.json([])
  if (p === '/user/assignable/search') return Response.json(site.people.filter(x => x.displayName.toLowerCase().includes(u.searchParams.get('query').toLowerCase())))
  let m = p.match(/^\/issue\/([^/]+)\/comment$/)
  if (m && init.method === 'POST') { site.comments.push({ key: m[1], body: JSON.parse(init.body).body }); return Response.json({ id: String(100 + site.comments.length) }) }
  m = p.match(/^\/issue\/([^/]+)$/)
  if (m) {
    const i = site.issues[m[1]]
    return Response.json({ key: m[1], fields: { status: { name: 'In Progress' }, summary: 'x', assignee: { accountId: i.assignee, displayName: i.assignee === me ? 'Me' : 'Someone Else' }, reporter: i.reporter && { accountId: i.reporter, displayName: 'Muhammad Hanzla' }, creator: { accountId: 'automation', displayName: 'Automation for Jira', accountType: 'app' }, comment: { comments: [{ author: { accountId: 'client', displayName: 'Hanzla Client' } }] } } })
  }
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })
const task = (ticket, over = {}) => ({ id: `k-${ticket}`, kind: 'ticket', ticket, title: `${ticket} x`, status: 'running', log: [], commentIds: [], newComments: [], ...over })

test('the code refuses on its own: empty, too long, secrets, local paths, an unmarked mention, a repeat, too many', () => {
  const t = task('FM-1')
  const no = (text, re, mention = [], tt = t) => assert.throws(() => poster.precheck(tt, { text, mention }), re, text.slice(0, 40))
  no('  ', /empty/)
  no('x'.repeat(poster.LIMITS.maxChars + 1), /characters/)
  no('Use token ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz to call it', /password, key or token/)
  no('connect with postgres://app:hunter22@db.internal:5432/fams', /password, key or token/)
  no('password: hunter22 works', /password, key or token/)
  no('See C:\\Users\\sheri\\Projects\\web-app\\scripts\\x.js', /file path on this machine/)
  no('Ran it from /c/Users/sheri/agent-worktrees/web-app-1', /file path on this machine/)
  no('Hi Hanzla, done', /Write @Hanzla in the text/, ['Hanzla'])
  poster.precheck(t, { text: 'Hi @Hanzla, done. Script: scripts/fm8595.js, see `src/modules/poi`', mention: ['Hanzla'] })
  const posted = task('FM-1', { jiraComments: [{ at: Date.now() - 36e5, text: 'Done,  the POIs   are live' }] })
  no('done, the POIs are live', /already posted/, [], posted)
  // no daily cap: a fourth comment within the hour is fine, as long as it is new text
  poster.precheck(task('FM-1', { jiraComments: [1, 2, 3].map(i => ({ at: Date.now() - i * 60e3, text: `n${i}` })) }), { text: 'one more' })
})

test('plain text becomes a Jira document: paragraphs, lists, bold, code, links and real mentions', () => {
  const d = jira.toAdf('Hi @Hanzla and @hanzla khan,\nsecond line\n\n- 1,511 rows\n- row `1114` skipped\n\n1. first\n2. **second**\n\nSee https://fams.atlassian.net/browse/FM-1. @Nobody stays text',
    [{ as: 'Hanzla', accountId: 'hanzla', name: 'Muhammad Hanzla' }, { as: 'Hanzla Khan', accountId: 'hanzla2', name: 'Hanzla Khan' }])
  assert.deepEqual(d.content.map(b => b.type), ['paragraph', 'bulletList', 'orderedList', 'paragraph'])
  const first = d.content[0].content
  assert.deepEqual(first.filter(n => n.type === 'mention').map(n => [n.attrs.id, n.attrs.text]), [['hanzla', '@Muhammad Hanzla'], ['hanzla2', '@Hanzla Khan']], 'the longer name wins, any case')
  assert.ok(first.some(n => n.type === 'hardBreak'))
  assert.deepEqual(d.content[1].content[1].content[0].content.find(n => n.marks)?.marks, [{ type: 'code' }])
  assert.deepEqual(d.content[2].content[1].content[0].content[0], { type: 'text', text: 'second', marks: [{ type: 'strong' }] })
  const last = d.content[3].content
  assert.equal(last.find(n => n.marks?.[0]?.type === 'link').text, 'https://fams.atlassian.net/browse/FM-1')
  assert.ok(last.some(n => n.type === 'text' && n.text.includes('@Nobody stays text')))
  assert.deepEqual(jira.toAdf('no mentions **here**').content[0].content.map(n => n.text), ['no mentions ', 'here'])
})

test('a ``` fence becomes a Jira code block, kept as written, with its language', () => {
  const sql = "BEGIN;\nWITH old AS (\n  SELECT * FROM famsv5.settings WHERE key = 'x'\n\n), upd AS (SELECT s.* FROM old s)\n-- `not code` and **not bold**\nCOMMIT;"
  const d = jira.toAdf(`Set (15 minutes):\n\n\`\`\`sql\n${sql}\n\`\`\`\n\nReset:\n\n\`\`\`\nSELECT 1;\n\`\`\`\n\n- after`)
  assert.deepEqual(d.content.map(b => b.type), ['paragraph', 'codeBlock', 'paragraph', 'codeBlock', 'bulletList'])
  assert.deepEqual(d.content[1], { type: 'codeBlock', attrs: { language: 'sql' }, content: [{ type: 'text', text: sql }] }, 'blank lines, backticks and stars inside stay as they are')
  assert.deepEqual(d.content[3], { type: 'codeBlock', content: [{ type: 'text', text: 'SELECT 1;' }] })
  const under = jira.toAdf('- run this:\n  ```sql\n  SELECT *\n    FROM a\n\n   WHERE b;\n  ```\n- then check')
  assert.deepEqual(under.content.map(b => b.type), ['bulletList', 'codeBlock', 'bulletList'], 'a fence indented under a bullet')
  assert.equal(under.content[1].content[0].text, 'SELECT *\n  FROM a\n\n WHERE b;', 'the fence\'s indent goes, the code\'s own stays')
  assert.deepEqual(jira.toAdf('```\n\n```').content, [{ type: 'codeBlock', content: [] }], 'an empty block has no empty text node')
  assert.equal(jira.toAdf('```sql\nno closing fence').content[0].type, 'paragraph', 'an unclosed fence stays text')
})

test('the poster\'s tools: it finds people, mentions only those the builder named and it looked up, and posts once', async () => {
  const chat = { id: 'poster-1' }
  const tools = Object.fromEntries(poster.toolsForTests(chat).map(x => [x.name, x.handler]))
  let published = null
  const job = { key: 'FM-1', text: 'Hi @Hanzla', mention: ['Hanzla'], found: new Map(), publish: async ms => { published = ms; return { id: '1', url: 'https://x/FM-1?focusedCommentId=1' } } }
  poster.jobsForTests.set(chat.id, job)
  const found = (await tools.jira_find_user({ name: 'hanzla' })).content[0].text
  assert.match(found, /Muhammad Hanzla · hanzla · on this ticket/)
  assert.match(found, /Hanzla Khan · hanzla2$/m)
  assert.match(found, /Hanzla Client · client · on this ticket/, 'someone on the ticket the team search does not find')
  assert.doesNotMatch(found, /Bot|Automation/, 'apps are not people')
  assert.match((await tools.post_comment({ mentions: [{ as: 'Usama', accountId: 'hanzla' }] })).content[0].text, /did not ask to mention "Usama"/)
  assert.match((await tools.post_comment({ mentions: [{ as: 'Hanzla', accountId: 'made-up' }] })).content[0].text, /not someone jira_find_user found/)
  assert.match((await tools.post_comment({ mentions: [] })).content[0].text, /Find Hanzla with jira_find_user first/)
  assert.equal(published, null)
  assert.match((await tools.post_comment({ mentions: [{ as: '@Hanzla', accountId: 'hanzla' }] })).content[0].text, /^Posted/)
  assert.deepEqual(published, [{ as: 'Hanzla', accountId: 'hanzla', name: 'Muhammad Hanzla' }])
  assert.deepEqual(job.result.mentions, ['Muhammad Hanzla'])
  assert.match((await tools.post_comment({ mentions: [{ as: 'Hanzla', accountId: 'hanzla' }] })).content[0].text, /already handled/)
  poster.jobsForTests.delete(chat.id)

  const other = { id: 'poster-2' }
  const t2 = Object.fromEntries(poster.toolsForTests(other).map(x => [x.name, x.handler]))
  const job2 = { key: 'FM-1', text: 'x', mention: [], found: new Map(), publish: async () => { throw new Error('should not post') } }
  poster.jobsForTests.set(other.id, job2)
  await t2.refuse_comment({ why: 'it is a note for the user' })
  assert.deepEqual(job2.result, { posted: false, why: 'The poster refused: it is a note for the user' })
  poster.jobsForTests.delete(other.id)
})

test('publishing posts as the user, on their own ticket only, and records it everywhere', async () => {
  const t = task('FM-1')
  const r = await tasks.publishComment(t, 'FM-1', 'Hi @Hanzla, done', [{ as: 'Hanzla', accountId: 'hanzla', name: 'Muhammad Hanzla' }], 'the POIs are live')
  assert.match(r.url, /FM-1\?focusedCommentId=101$/)
  const sent = site.comments.at(-1)
  assert.equal(sent.key, 'FM-1')
  assert.deepEqual(sent.body.content[0].content.map(n => n.type), ['text', 'mention', 'text'])
  assert.deepEqual(t.jiraComments.map(c => [c.text, c.mentions]), [['Hi @Hanzla, done', ['Muhammad Hanzla']]])
  assert.match(t.log.at(-1).text, /Commented on FM-1 in Jira, mentioning Muhammad Hanzla: the POIs are live/)
  const audit = fs.readFileSync(path.join(data, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.deepEqual([audit.tool, audit.decision], ['Comment in Jira (Agent Hub, automatic)', 'auto'])
  await assert.rejects(tasks.publishComment(t, 'FM-1', 'Hi @Hanzla, done', [], 'again'), /already posted/)
  await assert.rejects(tasks.publishComment(task('FM-3'), 'FM-3', 'hello', [], 'x'), /assigned to Someone Else, not you/)
  assert.equal(site.comments.length, 1)
})
