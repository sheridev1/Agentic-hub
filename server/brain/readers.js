// Code readers for the one-brain flow: they only fetch facts, straight from the source, so each fact is
// verified at the moment it is read (origin "code"). Facts written by agents or by yesterday's notebook
// go through the verifier instead.
import { randomUUID } from 'node:crypto'
import * as bitbucket from '../bitbucket.js'
import * as git from '../git.js'
import * as jira from '../jira.js'
import { buildOf, isUp, latestStatus, previewOf } from '../pipewatch.js'
import { load, save } from '../store.js'

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t }

export function fact ({ kind, title, detail = '', url = '', source, origin = 'code', meta = {} }) {
  const now = Date.now()
  return {
    id: randomUUID().slice(0, 8),
    kind,
    title: clip(title, 200),
    detail: clip(detail, 600),
    url,
    source,
    origin,
    fetchedAt: now,
    // read straight from the source just now; others wait for the verifier
    ...(origin === 'code' ? { status: 'verified', checkedAt: now, note: 'read from the source' } : { status: 'pending' }),
    meta
  }
}

// Worktrees (and the main checkout) holding uncommitted or unpushed work.
export async function gitReader (repo) {
  const out = []
  for (const w of await git.worktrees(repo)) {
    const l = await git.leftovers(w.path, repo).catch(() => null)
    if (!l || (!l.uncommitted && !l.unpushed.length)) continue
    // a folder whose files were wiped (every change a deletion) holds no work to save
    if (!l.unpushed.length && !l.changed && !l.created && l.deleted > 200) continue
    const where = w.path.toLowerCase() === repo.path.toLowerCase() ? 'your main checkout' : 'a worktree'
    const n = (k, word) => k && `${k} ${word}${k === 1 ? '' : 's'}`
    const parts = [n(l.changed, 'changed file'), n(l.created, 'new file'), n(l.deleted, 'deleted file'), n(l.unpushed.length, 'unpushed commit')].filter(Boolean)
    out.push(fact({
      kind: 'worktree',
      title: `${w.branch || 'detached HEAD'}: ${parts.join(', ')}`,
      detail: `In ${where} (${w.path}).${l.unpushed.length ? ` Unpushed: ${l.unpushed.slice(0, 3).join('; ')}` : ''}`,
      source: `git:${w.path}`,
      meta: { path: w.path, branch: w.branch, uncommitted: l.uncommitted, unpushed: l.unpushed.length, lastCommit: l.lastCommit, main: where === 'your main checkout' }
    }))
  }
  return out.sort((a, b) => b.meta.lastCommit - a.meta.lastCommit).slice(0, 15)
}

// Worktrees that can go: nothing in them is yours to lose. Never the main checkout, never one an Agent Hub
// chat still uses, never one with changed or new files or unpushed commits.
export async function cleanupCandidates (repo, inUse) {
  const used = new Set([...inUse].map(p => p.toLowerCase()))
  const base = `${repo.remote}/${repo.baseBranch}`
  const out = []
  for (const w of await git.worktrees(repo)) {
    if (w.path.toLowerCase() === repo.path.toLowerCase() || used.has(w.path.toLowerCase())) continue
    const l = await git.leftovers(w.path, repo).catch(() => null)
    if (!l || l.unpushed.length || l.changed || l.created) continue
    const name = w.branch || 'detached HEAD'
    if (l.deleted > 200) out.push({ path: w.path, branch: name, reason: `its files were deleted from the folder (${l.deleted}); nothing left to save`, force: true })
    else if (!l.deleted && await git.isMergedInto(w.path, base)) out.push({ path: w.path, branch: name, reason: `everything in it is already in ${repo.baseBranch}`, force: false })
  }
  return out
}

// Your open PRs (reviews, unresolved comments from others, pipeline, preview) and PRs waiting for your review.
export async function bitbucketReader (repo) {
  const bb = await bitbucket.connect(repo)
  const out = []
  const mine = await bb.openPullRequests(['author'])
  for (const pr of mine) {
    const url = pr.links?.html?.href
    const reviews = (pr.participants || []).filter(p => p.user?.uuid !== bb.me.uuid && p.state)
    const comments = (await bb.comments(pr.id)).filter(c => !c.deleted && !c.pending)
    const threads = comments.filter(c => !c.parent && c.user?.uuid !== bb.me.uuid && !c.resolution)
    const repliedTo = new Set(comments.filter(c => c.parent && c.user?.uuid === bb.me.uuid).map(c => c.parent.id))
    const st = latestStatus(await bb.statuses(pr.id), pr.source?.commit?.hash)
    const preview = previewOf(pr)
    const previewUp = preview ? await isUp(preview) : null
    out.push(fact({
      kind: 'pr',
      title: `#${pr.id} ${pr.title}`,
      detail: [
        `Branch ${pr.source?.branch?.name} → ${pr.destination?.branch?.name}`,
        `reviews: ${reviews.map(r => `${r.user.display_name} ${r.state}`).join(', ') || 'none'}`,
        `${threads.length} unresolved comment thread${threads.length === 1 ? '' : 's'} from others`,
        st ? `pipeline #${buildOf(st)} ${st.state}` : 'no pipeline',
        preview ? `preview ${preview} ${previewUp ? 'up' : 'down'}` : ''
      ].filter(Boolean).join(' · '),
      url,
      source: `bitbucket:pr/${pr.id}`,
      meta: { pr: pr.id, branch: pr.source?.branch?.name, destination: pr.destination?.branch?.name, reviews: reviews.map(r => ({ name: r.user.display_name, state: r.state })), pipeline: st ? { build: buildOf(st), state: st.state, url: st.url } : null, preview, previewUp, updated: pr.updated_on }
    }))
    for (const c of threads.slice(-10)) {
      const line = c.inline?.to ?? c.inline?.from
      out.push(fact({
        kind: 'comment',
        title: `#${pr.id}: ${c.user?.display_name} commented${c.inline?.path ? ` on ${c.inline.path}${line ? `:${line}` : ''}` : ''}`,
        detail: `"${clip(c.content?.raw, 400)}"${repliedTo.has(c.id) ? ' (you replied)' : ' (no reply from you yet)'}`,
        url: c.links?.html?.href,
        source: `bitbucket:pr/${pr.id}/comment/${c.id}`,
        meta: { pr: pr.id, commentId: c.id, author: c.user?.display_name, path: c.inline?.path, line, replied: repliedTo.has(c.id), created: c.created_on }
      }))
    }
  }
  const toReview = await bb.openPullRequests(['reviewer'])
  for (const pr of toReview) {
    const me = (pr.participants || []).find(p => p.user?.uuid === bb.me.uuid)
    if (me?.state === 'approved') continue
    out.push(fact({
      kind: 'review-request',
      title: `#${pr.id} ${pr.title}`,
      detail: `${pr.author?.display_name} asked you to review${me?.state ? ` (you: ${me.state})` : ''}; updated ${pr.updated_on?.slice(0, 16).replace('T', ' ')}`,
      url: pr.links?.html?.href,
      source: `bitbucket:pr/${pr.id}`,
      meta: { pr: pr.id, author: pr.author?.display_name }
    }))
  }
  return out
}

// Jira, read with the user's own API token: plain code, no tokens spent, and read as the user (the Atlassian
// connector can be signed in as someone else). Open tickets of the user, and the user's tickets that changed since.
export async function jiraReader (since, { site, accountId }) {
  const me = `"${accountId}"`
  const fields = ['summary', 'status', 'priority', 'labels', 'duedate', 'updated', 'assignee', 'comment']
  const [open, changed] = await Promise.all([
    jira.search(`assignee = ${me} AND statusCategory != Done ORDER BY priority DESC, updated DESC`, fields, 30),
    jira.search(`(assignee = ${me} OR reporter = ${me} OR watcher = ${me}) AND updated >= "${new Date(since).toISOString().slice(0, 10)}" ORDER BY updated DESC`, fields, 30)
  ])
  const seen = new Set()
  const out = []
  for (const i of [...open, ...changed]) {
    if (seen.has(i.key)) continue
    seen.add(i.key)
    const f = i.fields
    const last = (f.comment?.comments || []).at(-1)
    const lastNew = last && Date.parse(last.created) >= since
    const mine = f.assignee?.accountId === accountId
    out.push(fact({
      kind: 'jira',
      title: `${i.key} ${f.summary}`,
      detail: [
        `${f.status?.name}${f.priority?.name ? ` · ${f.priority.name}` : ''}${f.labels?.length ? ` · ${f.labels.join(', ')}` : ''}${f.duedate ? ` · due ${f.duedate}` : ''}`,
        mine ? 'assigned to the user' : `assigned to ${f.assignee?.displayName || 'nobody'}`,
        `updated ${f.updated?.slice(0, 16).replace('T', ' ')}`,
        ...(lastNew ? [`new comment by ${last.author?.displayName}: "${jira.adfText(last.body).replace(/\s+/g, ' ').slice(0, 300)}"`] : [])
      ].join(' · '),
      url: `${site}/browse/${i.key}`,
      source: `jira:${i.key}`,
      meta: { key: i.key }
    }))
  }
  return out
}

// Yesterday's notebook: written by the Brain, so it is checked again before anyone relies on it.
export function notebookReader (prev) {
  if (!prev) return []
  const out = []
  const from = { origin: 'notebook', source: `notebook:${prev.id}` }
  for (const t of prev.tasks || []) {
    if (['done', 'dropped'].includes(t.status)) continue
    out.push(fact({ ...from, kind: 'leftover-task', title: `Task not finished: ${t.title}`, detail: `Status ${t.status}${t.result?.summary ? `. Builder said: ${t.result.summary}` : ''}`, url: t.url || '', meta: { task: t } }))
  }
  for (const d of prev.drafts || []) {
    if (d.status !== 'waiting') continue
    out.push(fact({ ...from, kind: 'leftover-draft', title: `Draft never sent: ${d.title || d.type}`, detail: clip(d.text, 300), meta: { draft: d } }))
  }
  const w = prev.wrapup
  for (const p of w?.promises || []) out.push(fact({ ...from, kind: 'promise', title: `Promise: ${p}` }))
  for (const t of w?.tomorrow || []) out.push(fact({ ...from, kind: 'leftover', title: t }))
  if (!w) for (const n of prev.state?.next || []) out.push(fact({ ...from, kind: 'leftover', title: `Was next: ${n}` }))
  for (const n of prev.state?.waiting || []) out.push(fact({ ...from, kind: 'waiting', title: `Was waiting on: ${n}` }))
  return out
}

// Codes, keys and passwords people paste into Chat never reach the Brain.
const SECRET = [
  /\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,}){2,}\b/g, // license keys and codes like ABCD-EFGH-IJKL
  /\b(?:pass(?:word)?|pwd|otp|pin|token|secret|key)\b\s*[:=]?\s*\S+/gi,
  /\b[A-Za-z0-9+/_-]{28,}={0,2}\b/g // long tokens
]
const hideSecrets = s => SECRET.reduce((t, re) => t.replace(re, '[hidden]'), String(s || ''))
const messageText = m => hideSecrets(m.text || m.formattedText).trim() || (m.attachment?.length ? '(sent an attachment)' : m.cardsV2?.length ? '(sent a card)' : '(sent something without text)')

// Your own Chat user id, without the memberships permission: the one sender who shows up across many of your
// DMs (everyone else shows up in one). Worked out once, then remembered in data/brain/google.json.
async function myChatId (g, dms) {
  const known = load('brain/google.json', {}).me
  if (known) return known
  const recent = [...dms].sort((a, b) => String(b.lastActiveTime || '').localeCompare(String(a.lastActiveTime || ''))).slice(0, 12)
  const seenIn = new Map()
  for (const s of recent) {
    const msgs = (await g.google(`https://chat.googleapis.com/v1/${s.name}/messages?${new URLSearchParams({ pageSize: '25', orderBy: 'createTime desc' })}`)).messages || []
    for (const id of new Set(msgs.map(m => m.sender?.name).filter(Boolean))) seenIn.set(id, (seenIn.get(id) || 0) + 1)
  }
  const [id, n] = [...seenIn.entries()].sort((a, b) => b[1] - a[1])[0] || []
  if (!id || n < 3) return null
  save('brain/google.json', { me: id, foundAt: Date.now() })
  return id
}

// Google Chat DMs and @mentions since `since`, and today's meetings. Needs the read scopes in mcp/gchat.js;
// with an older sign-in it reports what is missing instead of failing.
export async function googleReader (since) {
  const g = await import('../../mcp/gchat.js')
  const scopes = await g.grantedScopes()
  const has = s => scopes.some(x => x.endsWith(s))
  const out = []
  const missing = []
  // Chat and Calendar fail separately: a Calendar API that isn't enabled must not hide the Chat messages
  const part = async (name, fn) => { try { await fn() } catch (e) { missing.push(`${name} (${e.message.slice(0, 140)})`) } }
  if (has('chat.messages.readonly') && has('chat.spaces.readonly')) await part('Chat', async () => {
    const sinceIso = new Date(since).toISOString()
    const spaces = (await g.google(`https://chat.googleapis.com/v1/spaces?pageSize=200`)).spaces || []
    const active = spaces.filter(s => !s.lastActiveTime || s.lastActiveTime > sinceIso)
    const isDmSpace = s => s.spaceType === 'DIRECT_MESSAGE' || s.type === 'DM'
    const dms = active.filter(isDmSpace)
    const me = await myChatId(g, spaces.filter(isDmSpace))
    if (!me) throw new Error('could not tell which Chat sender is you yet; send a message in two DMs and it will work')
    for (const s of active.slice(0, 40)) {
      const isDm = dms.includes(s)
      const q = new URLSearchParams({ pageSize: '50', orderBy: 'createTime desc', filter: `createTime > "${sinceIso}"` })
      const msgs = (await g.google(`https://chat.googleapis.com/v1/${s.name}/messages?${q}`)).messages || []
      for (const m of msgs) {
        if (m.sender?.name === me) continue
        const mentioned = (m.annotations || []).some(a => a.type === 'USER_MENTION' && a.userMention?.user?.name === me)
        if (!isDm && !mentioned) continue
        out.push(fact({
          kind: isDm ? 'chat-dm' : 'chat-mention',
          title: `${m.sender?.displayName || 'Someone'}${isDm ? '' : ` in ${s.displayName}`}: ${clip(messageText(m), 120)}`,
          detail: clip(messageText(m), 500),
          url: `https://chat.google.com/${s.name.replace('spaces/', isDm ? 'dm/' : 'room/')}`,
          source: `gchat:${m.name}`,
          // thread, text and spaceName: the answer agent (tasks.js asks) reads the thread and replies in it
          meta: { space: s.name, message: m.name, thread: m.thread?.name || '', spaceName: s.displayName || '', sender: m.sender?.displayName, at: m.createTime, dm: isDm, text: messageText(m).slice(0, 4000) }
        }))
      }
    }
  })
  else missing.push('Chat (read)')
  if (has('calendar.events.readonly')) await part('Calendar', async () => {
    const start = new Date(); start.setHours(0, 0, 0, 0)
    const end = new Date(start); end.setDate(end.getDate() + 1)
    const q = new URLSearchParams({ timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '30' })
    const events = (await g.google(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`)).items || []
    for (const e of events) {
      if (e.status === 'cancelled' || !e.start?.dateTime) continue
      const mine = (e.attendees || []).find(a => a.self)
      if (mine?.responseStatus === 'declined') continue
      const t = d => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      out.push(fact({ kind: 'meeting', title: `${t(e.start.dateTime)}–${t(e.end.dateTime)} ${e.summary || 'Busy'}`, url: e.htmlLink, source: `gcal:${e.id}`, meta: { start: e.start.dateTime, end: e.end.dateTime } }))
    }
  })
  else missing.push('Calendar')
  return { facts: out, missing }
}
