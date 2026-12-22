// Files for agents: a Jira ticket's attachments saved for the Read tool, and files the user attaches in a chat.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const { data } = setup()
const files = await server('files.js')
const jira = await server('jira.js')

// a fake Jira: one ticket with attachments, and the bytes of each one
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const ticket = {
  'FM-1': [
    { id: 11, filename: 'screen.png', mimeType: 'image/png', size: png.length, author: { displayName: 'QA' }, created: '2026-12-10T10:00:00.000+0400' },
    { id: 12, filename: 'screen.png', mimeType: 'image/png', size: png.length, author: { displayName: 'QA' }, created: '2026-12-10T11:00:00.000+0400' },
    { id: 13, filename: 'data:sheet?.xlsx', mimeType: 'application/vnd.ms-excel', size: 3, author: { displayName: 'PM' }, created: '2026-12-09T09:00:00.000+0400' },
    { id: 14, filename: 'huge.mov', mimeType: 'video/quicktime', size: 900 * 1024 ** 2, author: { displayName: 'PM' }, created: '2026-12-09T09:00:00.000+0400' }
  ]
}
const fetched = []
globalThis.fetch = async url => {
  const u = new URL(url)
  fetched.push(u.pathname + u.search)
  const issue = u.pathname.match(/\/issue\/([^/]+)$/)
  if (issue) return Response.json({ key: issue[1], fields: { attachment: ticket[issue[1]] || [] } })
  const content = u.pathname.match(/\/attachment\/content\/(\d+)$/)
  if (content) return new Response(content[1] === '13' ? Buffer.from('abc') : png)
  return new Response('{}', { status: 404 })
}
Object.assign(process.env, { JIRA_API_TOKEN: 'token', JIRA_EMAIL: 'me@example.com' })

test('a file name is safe on Windows and keeps its extension', () => {
  assert.equal(files.safeName('a/b\\report.pdf'), 'report.pdf')
  assert.equal(files.safeName('data:sheet?.xlsx'), 'data_sheet_.xlsx')
  assert.equal(files.safeName('  ..hidden. '), 'hidden')
  assert.equal(files.safeName('CON.txt'), '_CON.txt')
  assert.equal(files.safeName(''), 'file')
})

test('a ticket\'s attachments are saved by name, the same name twice gets the id, an oversized one is skipped', async () => {
  const r = await files.jiraAttachments('fm-1')
  assert.deepEqual(r.saved.map(f => f.name), ['screen (11).png', 'screen (12).png', 'data_sheet_.xlsx'])
  for (const f of r.saved) assert.ok(fs.existsSync(f.path), f.path)
  assert.ok(r.saved[0].path.startsWith(path.join(data, 'files', 'jira', 'FM-1').split(path.sep).join('/')))
  assert.deepEqual(fs.readFileSync(r.saved[0].path), png)
  assert.deepEqual(r.skipped.map(s => s.name), ['huge.mov'])
  assert.ok(fetched.some(p => p === '/rest/api/3/attachment/content/11?redirect=false'), 'downloads ask Jira for the file itself, not a redirect')
  const text = files.attachmentsText('FM-1', r)
  assert.match(text, /Saved 3 attachment\(s\) of FM-1/)
  assert.match(text, /huge\.mov: 900\.0 MB, over 25 MB/)
})

test('asking again downloads nothing already saved, and names pick only those attachments', async () => {
  fetched.length = 0
  const r = await files.jiraAttachments('FM-1', { names: ['data:sheet?.xlsx', 'missing.pdf'] })
  assert.deepEqual(r.saved.map(f => f.name), ['data_sheet_.xlsx'])
  assert.deepEqual(r.skipped, [{ name: 'missing.pdf', why: 'no attachment with that name' }])
  assert.equal(fetched.filter(p => p.includes('/attachment/content/')).length, 0)
})

test('a ticket without attachments says so, and a bad key is refused', async () => {
  assert.equal(files.attachmentsText('FM-2', await files.jiraAttachments('FM-2')), 'FM-2 has no attachments.')
  await assert.rejects(files.jiraAttachments('../etc'), /not a Jira key/)
})

test('a screenshot pasted in a description shows where it was, by name', () => {
  const doc = { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'The map is wrong:' }] },
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x', type: 'file', alt: 'map.png' } }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'see above' }] }
  ] }
  assert.equal(jira.adfText(doc), 'The map is wrong:\n[attached: map.png]\nsee above')
})

test('files attached in a chat are saved for the session, and the chat shows only their names', () => {
  const up = name => ({ name, mediaType: 'application/pdf', data: Buffer.from(name).toString('base64') })
  const saved = files.saveUploads('chat-1', [up('spec.pdf'), up('spec.pdf'), up('a · b (1).log')])
  assert.deepEqual(saved.map(f => f.name), ['spec.pdf', 'spec (2).pdf', 'a · b (1).log'])
  assert.equal(fs.readFileSync(saved[2].path, 'utf8'), 'a · b (1).log')
  const said = `Please check these\n\n${files.filesNote(saved)}`
  assert.match(said, /Read each one with the Read tool/)
  assert.ok(said.includes(saved[1].path))
  assert.deepEqual(files.filesIn(said), ['spec.pdf', 'spec (2).pdf', 'a · b (1).log'])
  assert.equal(files.stripFilesNote(said).trim(), 'Please check these')
  assert.throws(() => files.saveUploads('../x', [up('a.txt')]), /Bad chat id/)
  files.removeChatFiles('chat-1')
  assert.ok(!fs.existsSync(path.dirname(saved[0].path)))
})
