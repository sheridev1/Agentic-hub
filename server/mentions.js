// The Jira mention watcher: a comment that @mentions the user, on any ticket (theirs or a teammate's), goes to the
// answer agent (tasks.js fromMention), which reads the ticket, works out what they are asking for (a question, an
// issue, a feature request or something else) and answers it. Plain code reads Jira every few minutes with the
// user's own token: nothing is spent until someone mentions the user.
//   which comments: on tickets updated since the last check, by a person (not the user, not an app), created or
//   edited since then, whose text holds a real mention of the user (typed text "@Name" is not one)
import { config } from './config.js'
import * as jira from './jira.js'
import { load, save } from './store.js'

const FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'comment']
const FIRST_LOOKBACK = 24 * 36e5 // the first check looks back a day
const MAX_LOOKBACK = 3 * 864e5 // after the laptop was off for days, three days at most
const SEEN_MAX = 2000

// does this comment (ADF) mention the account?
export function mentions (node, accountId) {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'mention' && node.attrs?.id === accountId) return true
  return (node.content || []).some(n => mentions(n, accountId))
}

// the comment without its mentions of the account: for a title ("Hi @Me can you…" → "Hi can you…")
const without = (node, accountId) => node && typeof node === 'object'
  ? { ...node, content: (node.content || []).filter(n => !(n.type === 'mention' && n.attrs?.id === accountId)).map(n => without(n, accountId)) }
  : node

// The new comments that mention me, oldest first. issues: a search's issues with the fields above.
export function findMentions (issues, { me, since, seen = new Set(), site = config.jira.site }) {
  const out = []
  for (const i of issues) {
    const f = i.fields || {}
    for (const c of f.comment?.comments || []) {
      if (seen.has(String(c.id)) || !(Date.parse(c.updated || c.created) > since)) continue
      if (!c.author || c.author.accountId === me || c.author.accountType === 'app') continue
      if (!mentions(c.body, me)) continue
      out.push({
        key: i.key, summary: f.summary || '', status: f.status?.name || '', type: f.issuetype?.name || '', priority: f.priority?.name || '',
        assignee: f.assignee?.displayName || '', yours: f.assignee?.accountId === me,
        commentId: String(c.id), from: c.author.displayName || 'Someone', fromId: c.author.accountId, at: c.created,
        text: jira.adfText(c.body).trim(),
        gist: jira.adfText(without(c.body, me)).replace(/\s+/g, ' ').replace(/^[\s,.:;!-]+/, '').trim(),
        url: `${site}/browse/${i.key}?focusedCommentId=${c.id}`
      })
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

let st = { since: 0, seen: [], lastCheck: 0, lastError: '', found: 0, ...load('mentions.json', {}) }
let checking = false
export const status = () => ({ since: st.since, lastCheck: st.lastCheck, lastError: st.lastError, found: st.found })

// One check. onMention(m) gets each new mention (tasks.js fromMention).
export async function check ({ onMention, now = Date.now(), me = config.jira.accountId } = {}) {
  if (checking || !jira.hasToken() || !me) return status()
  checking = true
  try {
    const since = Math.max(st.since || now - FIRST_LOOKBACK, now - MAX_LOOKBACK)
    // a couple of minutes of overlap with the last check: the seen ids keep a comment from counting twice
    const minutes = Math.ceil((now - since) / 60e3) + 2
    const issues = await jira.searchAll(`updated >= -${minutes}m ORDER BY updated DESC`, FIELDS, 500)
    for (const i of issues) {
      const c = i.fields?.comment
      if (c && c.total > (c.comments || []).length) c.comments = await jira.recentComments(i.key, 50).catch(() => c.comments)
    }
    const seen = new Set(st.seen)
    const found = findMentions(issues, { me, since: since - 2 * 60e3, seen })
    for (const m of found) {
      seen.add(m.commentId)
      try { await onMention?.(m) } catch (e) { console.error(`mentions: ${m.key} ${m.commentId}:`, e.message) }
    }
    st = { ...st, since: now, seen: [...seen].slice(-SEEN_MAX), lastCheck: now, lastError: '', found: st.found + found.length }
  } catch (e) {
    st.lastError = e.message
    st.lastCheck = now
  } finally {
    checking = false
    save('mentions.json', st)
  }
  return status()
}
