// Jira writes as the user, used only when they tap Send on a Brain draft (worklogs). The Atlassian connector
// can be signed in as someone else, so writes go through the user's own API token instead:
// JIRA_API_TOKEN (classic or scoped) with JIRA_EMAIL (falls back to BITBUCKET_EMAIL) in .env.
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
  for (const c of node.content || []) adfText(c, out)
  if (['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote'].includes(node.type)) out.push('\n')
  return out.join('').replace(/\n{3,}/g, '\n\n').trim()
}

// Issues for a JQL query (read-only), newest API
export const search = (jql, fields, max = 30) =>
  call(`/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields.join(',')}&maxResults=${max}`).then(r => r.issues || [])

// One issue as readable text for an agent: fields, description and the last comments (read-only)
export async function issueText (key, comments = 5) {
  const i = await call(`/issue/${encodeURIComponent(key)}?fields=summary,status,assignee,reporter,priority,labels,duedate,updated,description,comment,issuelinks`)
  const f = i.fields
  const cs = (f.comment?.comments || []).slice(-comments)
  return [
    `${i.key} ${f.summary}`,
    `Status: ${f.status?.name} · Assignee: ${f.assignee?.displayName || 'nobody'} · Reporter: ${f.reporter?.displayName || '?'} · Priority: ${f.priority?.name || '-'} · Labels: ${(f.labels || []).join(', ') || '-'} · Due: ${f.duedate || '-'} · Updated: ${f.updated?.slice(0, 16)}`,
    ...(f.issuelinks?.length ? [`Links: ${f.issuelinks.map(l => `${l.type?.outward || l.type?.name} ${(l.outwardIssue || l.inwardIssue)?.key}`).join(', ')}`] : []),
    `Description:\n${adfText(f.description).slice(0, 4000) || '(none)'}`,
    `Last ${cs.length} of ${f.comment?.total || 0} comments:`,
    ...cs.map(c => `- ${c.author?.displayName} on ${c.created?.slice(0, 16)}:\n${adfText(c.body).slice(0, 1500)}`),
    `${config.jira.site}/browse/${i.key}`
  ].join('\n')
}

// One issue's fields (read-only), e.g. getIssue('FM-8314', ['assignee', 'status'])
export const getIssue = (key, fields) => call(`/issue/${encodeURIComponent(key)}?fields=${fields.join(',')}`)

// The moves the issue's workflow allows from where it is now (read-only): [{ id, name, to, category }]
export const transitions = key => call(`/issue/${encodeURIComponent(key)}/transitions`)
  .then(r => (r.transitions || []).map(t => ({ id: t.id, name: t.name, to: t.to?.name || t.name, category: t.to?.statusCategory?.key || '' })))

// Move the issue (a write, as the token's owner): only from the user's own tap in Agent Hub.
export const transition = (key, id) => call(`/issue/${encodeURIComponent(key)}/transitions`, { method: 'POST', body: { transition: { id: String(id) } } })

// Who the token belongs to (read-only): Jira writes from Agent Hub show under this person.
export const whoAmI = () => call('/myself').then(u => ({ name: u.displayName, accountId: u.accountId, isConfigured: u.accountId === config.jira.accountId }))

async function call (path, { method = 'GET', body } = {}) {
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
      signal: AbortSignal.timeout(30e3)
    })
    if (res.ok) return res.status === 204 ? null : res.json()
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
