// Jira writes as the user, used only when they tap Send on a Brain draft (worklogs). The Atlassian connector
// can be signed in as someone else, so writes go through the user's own API token instead:
// JIRA_API_TOKEN (classic or scoped) with JIRA_EMAIL (falls back to BITBUCKET_EMAIL) in .env.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'

const NO_TOKEN = 'Add JIRA_API_TOKEN (and JIRA_EMAIL) to .env so Jira changes are made as you. See README → One Brain.'

export const hasToken = () => !!process.env.JIRA_API_TOKEN && !!(process.env.JIRA_EMAIL || process.env.BITBUCKET_EMAIL)

// Jira's rich text (ADF) as plain text
export function adfText (node, out = []) {
  if (!node) return ''
  if (typeof node === 'string') return node
  if (node.type === 'text') out.push(node.text)
  else if (node.type === 'mention') out.push(node.attrs?.text || '@someone')
  else if (node.type === 'hardBreak') out.push('\n')
  // a pasted screenshot or file: its name, so the reader knows to open the attachment (alt is the file name when Jira has one)
  else if (node.type === 'media' || node.type === 'mediaInline') out.push(`[attached: ${node.attrs?.alt || 'a file'}]`)
  for (const c of node.content || []) adfText(c, out)
  if (['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'mediaSingle', 'mediaGroup'].includes(node.type)) out.push('\n')
  return out.join('').replace(/\n{3,}/g, '\n\n').trim()
}

// Issues for a JQL query (read-only), newest API
export const search = (jql, fields, max = 30) =>
  call(`/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields.join(',')}&maxResults=${max}`).then(r => r.issues || [])

// The same, page after page (100 a page) up to max issues
export async function searchAll (jql, fields, max = 300) {
  const out = []
  let token = ''
  while (out.length < max) {
    const r = await call(`/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields.join(',')}&maxResults=${Math.min(100, max - out.length)}${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}`)
    out.push(...(r.issues || []))
    token = r.nextPageToken
    if (!token || !r.issues?.length) break
  }
  return out
}

// An issue's latest comments, newest first (read-only): a search gives only the first 20 of a long thread
export const recentComments = (key, max = 50) => call(`/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${max}`).then(r => r.comments || [])

const kb = n => n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`
const toAttachment = a => ({ id: String(a.id), filename: a.filename, mimeType: a.mimeType || 'application/octet-stream', size: a.size || 0, author: a.author?.displayName || '', created: a.created || '' })

// One issue as readable text for an agent: fields, description, attachments and the last comments (read-only)
export async function issueText (key, comments = 5) {
  const i = await call(`/issue/${encodeURIComponent(key)}?fields=summary,status,assignee,reporter,priority,labels,duedate,updated,description,comment,issuelinks,attachment`)
  const f = i.fields
  const cs = (f.comment?.comments || []).slice(-comments)
  const files = (f.attachment || []).map(toAttachment)
  return [
    `${i.key} ${f.summary}`,
    `Status: ${f.status?.name} · Assignee: ${f.assignee?.displayName || 'nobody'} · Reporter: ${f.reporter?.displayName || '?'} · Priority: ${f.priority?.name || '-'} · Labels: ${(f.labels || []).join(', ') || '-'} · Due: ${f.duedate || '-'} · Updated: ${f.updated?.slice(0, 16)}`,
    ...(f.issuelinks?.length ? [`Links: ${f.issuelinks.map(l => `${l.type?.outward || l.type?.name} ${(l.outwardIssue || l.inwardIssue)?.key}`).join(', ')}`] : []),
    `Description:\n${adfText(f.description).slice(0, 4000) || '(none)'}`,
    ...(files.length ? [
      `Attachments (${files.length}). Screenshots, specs and sheets often hold what the description leaves out: save them with jira_attachments, or node "${cliPath}" attachments ${i.key}, and read the ones that bear on the work:`,
      ...files.map(a => `- ${a.filename} · ${a.mimeType} · ${kb(a.size)} · from ${a.author || '?'} on ${a.created.slice(0, 10)}`)
    ] : []),
    `Last ${cs.length} of ${f.comment?.total || 0} comments:`,
    ...cs.map(c => `- ${c.author?.displayName} on ${c.created?.slice(0, 16)}:\n${adfText(c.body).slice(0, 1500)}`),
    `${config.jira.site}/browse/${i.key}`
  ].join('\n')
}

// A ticket's attachments (read-only): [{ id, filename, mimeType, size, author, created }]
export const attachments = key => call(`/issue/${encodeURIComponent(key)}?fields=attachment`).then(i => (i.fields?.attachment || []).map(toAttachment))

// One attachment's bytes (read-only). redirect=false: Jira sends the file itself, not a redirect to its media
// server (a redirect to another host would drop the Authorization header).
export const attachmentContent = id => request(`/attachment/content/${encodeURIComponent(id)}?redirect=false`, { timeout: 120e3 })
  .then(async res => Buffer.from(await res.arrayBuffer()))

// One issue's fields (read-only), e.g. getIssue('FM-8314', ['assignee', 'status'])
export const getIssue = (key, fields) => call(`/issue/${encodeURIComponent(key)}?fields=${fields.join(',')}`)

// The moves the issue's workflow allows from where it is now (read-only): [{ id, name, to, category }]
export const transitions = key => call(`/issue/${encodeURIComponent(key)}/transitions`)
  .then(r => (r.transitions || []).map(t => ({ id: t.id, name: t.name, to: t.to?.name || t.name, category: t.to?.statusCategory?.key || '' })))

// Move the issue (a write, as the token's owner): the user's tap, or Agent Hub by itself on the user's own tickets
// (tasks.js autoMove, jira_move).
export const transition = (key, id) => call(`/issue/${encodeURIComponent(key)}/transitions`, { method: 'POST', body: { transition: { id: String(id) } } })

// Who the token belongs to (read-only): Jira writes from Agent Hub show under this person.
export const whoAmI = () => call('/myself').then(u => ({ name: u.displayName, accountId: u.accountId, isConfigured: u.accountId === config.jira.accountId }))

async function call (path, { method = 'GET', body } = {}) {
  const res = await request(path, { method, body })
  return res.status === 204 ? null : res.json()
}

// The response of a Jira REST call that succeeded, or an error that says why it failed
async function request (path, { method = 'GET', body, timeout = 30e3 } = {}) {
  if (!hasToken()) throw new Error(NO_TOKEN)
  const auth = `Basic ${Buffer.from(`${process.env.JIRA_EMAIL || process.env.BITBUCKET_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64')}`
  // a classic token works on the site; a scoped one only through the API gateway
  const bases = [config.jira.site, config.jira.cloudId && `https://api.atlassian.com/ex/jira/${config.jira.cloudId}`].filter(Boolean)
  let last
  for (const base of bases) {
    const res = await fetch(`${base}/rest/api/3${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout)
    })
    if (res.ok) return res
    const json = await res.json().catch(() => null)
    last = new Error(`Jira ${res.status}: ${json?.errorMessages?.join(' ') || json?.message || res.statusText}`)
    if (res.status !== 401 && res.status !== 403) break
  }
  throw last
}

// started: an ISO time; Jira wants 2026-11-30T09:00:00.000+0400
const jiraTime = d => {
  const off = -d.getTimezoneOffset()
  const pad = n => String(Math.floor(Math.abs(n))).padStart(2, '0')
  const local = new Date(d.getTime() + off * 60e3).toISOString().slice(0, 23)
  return `${local}${off >= 0 ? '+' : '-'}${pad(off / 60)}${pad(off % 60)}`
}

export async function addWorklog (issue, timeSpent, started, comment) {
  const body = {
    timeSpent,
    started: jiraTime(started ? new Date(started) : new Date()),
    ...(comment ? { comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: comment }] }] } } : {})
  }
  const r = await call(`/issue/${encodeURIComponent(issue)}/worklog`, { method: 'POST', body })
  return `${config.jira.site}/browse/${issue}?focusedWorklogId=${r?.id || ''}`
}

// People by name (read-only): real, active accounts only, not apps. The site-wide search needs the "Browse users and
// groups" permission, which the user's token doesn't have (it answers [] for everyone), so the people who can be
// assigned on the issue come first: the project's team.
export async function findUsers (query, { issueKey, max = 10 } = {}) {
  const q = encodeURIComponent(query)
  const lists = await Promise.all([
    issueKey && call(`/user/assignable/search?issueKey=${encodeURIComponent(issueKey)}&query=${q}&maxResults=${max}`).catch(() => []),
    call(`/user/search?query=${q}&maxResults=${max}`).catch(() => [])
  ])
  const seen = new Map()
  for (const u of lists.flat().filter(Boolean)) if (u.accountType === 'atlassian' && u.active !== false && !seen.has(u.accountId)) seen.set(u.accountId, { accountId: u.accountId, name: u.displayName })
  return [...seen.values()].slice(0, max)
}

// Post a comment (a write, as the token's owner): Agent Hub's poster agent, for a builder (poster.js).
// body: an ADF document (toAdf)
export const addComment = (key, body) => call(`/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: { body } })
  .then(c => ({ id: c?.id, url: `${config.jira.site}/browse/${encodeURIComponent(key)}?focusedCommentId=${c?.id || ''}` }))

// Plain text → an ADF document Jira renders: paragraphs (a blank line between them), "- " bullet and "1. " numbered
// lists, ``` code blocks (```sql for a language), **bold**, `code`, links, and mentions: each "@<as>" of mentions [{ as, accountId, name }] becomes a real
// mention, which notifies that person (typed text "@Name" does not).
export function toAdf (text, mentions = []) {
  const ms = [...mentions].filter(m => m.as && m.accountId).sort((a, b) => b.as.length - a.as.length)
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const TOKEN = new RegExp([
    ms.length && `@(${ms.map(m => esc(m.as)).join('|')})(?![\\w])`,
    '\\*\\*([^*\\n]+)\\*\\*', '`([^`\\n]+)`', '(https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?\'"])'
  ].filter(Boolean).join('|'), 'gi')
  const inline = s => {
    const out = []
    let at = 0
    const plain = str => str && out.push({ type: 'text', text: str })
    for (const m of s.matchAll(TOKEN)) {
      plain(s.slice(at, m.index))
      const [whole, ...g] = m
      const [mention, bold, code, url] = ms.length ? g : [undefined, ...g]
      if (mention) {
        const p = ms.find(x => x.as.toLowerCase() === mention.toLowerCase())
        out.push({ type: 'mention', attrs: { id: p.accountId, text: `@${p.name || p.as}`, accessLevel: '' } })
      } else if (bold) out.push({ type: 'text', text: bold, marks: [{ type: 'strong' }] })
      else if (code) out.push({ type: 'text', text: code, marks: [{ type: 'code' }] })
      else if (url) out.push({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] })
      else plain(whole)
      at = m.index + whole.length
    }
    plain(s.slice(at))
    return out
  }
  const para = lines => ({ type: 'paragraph', content: lines.flatMap((l, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...inline(l)]) })
  const list = (type, items, marker) => ({ type, content: items.map(l => ({ type: 'listItem', content: [{ type: 'paragraph', content: inline(l.replace(marker, '')) }] })) })
  const blocks = s => s.trim() ? s.trim().split(/\n\s*\n/).map(b => b.split('\n').map(l => l.trimEnd())).map(lines =>
    lines.every(l => /^\s*[-*]\s+/.test(l)) ? list('bulletList', lines, /^\s*[-*]\s+/)
      : lines.every(l => /^\s*\d+[.)]\s+/.test(l)) ? list('orderedList', lines, /^\s*\d+[.)]\s+/)
        : para(lines)) : []
  // a ``` fence (``` or ```sql) is a code block, kept as written: blank lines inside it do not split it. A fence
  // indented under a bullet counts too; its own indent is taken off every line, so the code stays aligned
  const parts = String(text || '').replace(/\r\n/g, '\n').split(/^([^\S\n]*)```([\w+#-]*)[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```[^\S\n]*$/m)
  const code = (indent, s) => indent ? s.split('\n').map(l => l.startsWith(indent) ? l.slice(indent.length) : l.trimStart()).join('\n') : s
  const content = parts.flatMap((p, i) => i % 4 === 0 ? blocks(p)
    : i % 4 === 2 ? [{ type: 'codeBlock', ...(p ? { attrs: { language: p } } : {}), content: parts[i + 1] ? [{ type: 'text', text: code(parts[i - 1], parts[i + 1]) }] : [] }]
      : [])
  return { type: 'doc', version: 1, content }
}

// For agents outside Agent Hub's task chats (the terminal, other chats):
//   node server/jira.js attachments FM-1234 [--out <folder>] [file name ...]
export const cliPath = fileURLToPath(import.meta.url).replace(/\\/g, '/')
async function cli ([cmd, key, ...rest]) {
  if (cmd !== 'attachments' || !key) throw new Error('Usage: node jira.js attachments <ticket key> [--out <folder>] [file name ...]')
  const at = rest.indexOf('--out')
  const dir = at >= 0 ? path.resolve(rest[at + 1] || '.') : undefined
  const names = rest.filter((_, i) => at < 0 || (i !== at && i !== at + 1))
  const files = await import('./files.js')
  console.log(files.attachmentsText(key.toUpperCase(), await files.jiraAttachments(key, { names, dir })))
}
if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  cli(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1) })
}
