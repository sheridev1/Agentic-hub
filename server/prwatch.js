// PR watcher: reports new comments, review changes and merges on your open PRs (see watcher.js).
// New comments by others also go to the learner (brain/index.js) as a 'review_comments' event.
import { hooks } from './agent.js'
import * as bitbucket from './bitbucket.js'
import { config } from './config.js'
import { clip, createWatcher, oneLine, prHead } from './watcher.js'

export const MARK = '🔔 PR watcher' // also matched in web/src/components/MessageItem.vue
const opts = config.prWatch
const repo = config.repos.find(r => r.name === opts.repo)
const REVIEW = { approved: 'approved', changes_requested: 'requested changes' }
const CLOSED = { MERGED: 'was merged', DECLINED: 'was declined', SUPERSEDED: 'was superseded' }

function commentLine (c, byId, me) {
  const name = u => u?.uuid === me.uuid ? 'You' : u?.display_name || 'Someone'
  const parent = c.parent && byId.get(c.parent.id)
  const what = parent ? `replied to ${parent.user?.uuid === me.uuid ? 'your' : `${name(parent.user)}'s`} comment “${oneLine(parent.content?.raw, 80)}”` : 'commented'
  const line = c.inline?.to ?? c.inline?.from
  const where = c.inline?.path ? ` on \`${c.inline.path}${line ? `:${line}` : ''}\`` : ''
  const quote = clip(c.content?.raw, 500).split('\n').map(l => `  > ${l}`).join('\n')
  return `- **${name(c.user)}** ${what}${where}${c.resolution ? ' _(resolved)_' : ''} · [open](${c.links?.html?.href})\n${quote}`
}

// A reviewer's comment as data for the learner, or null when there is nothing to learn from it
// (the user's own, an app's, deleted, or just "ok" / "done" / "thanks").
const TRIVIAL = /^[\s\W]*(ok(ay)?|done|thanks?( you)?|lgtm|\+1|fixed|resolved|nice|great|approved?)[\s\W]*$/i
export function reviewComment (c, byId, me) {
  const raw = (c.content?.raw || '').trim()
  if (c.deleted || c.pending || c.user?.uuid === me.uuid || c.user?.type === 'app_user' || raw.length < 12 || TRIVIAL.test(raw)) return null
  const parent = c.parent && byId.get(c.parent.id)
  return {
    id: c.id,
    author: c.user?.display_name || 'Someone',
    at: c.created_on,
    path: c.inline?.path || '',
    line: c.inline?.to ?? c.inline?.from ?? null,
    text: clip(raw, 4000),
    url: c.links?.html?.href || '',
    ...(parent ? { parent: { author: parent.user?.uuid === me.uuid ? 'the user' : parent.user?.display_name || 'Someone', text: oneLine(parent.content?.raw, 400) } } : {})
  }
}

const reviewsOf = (pr, me) => Object.fromEntries((pr.participants || [])
  .filter(p => p.user?.uuid !== me.uuid && p.state)
  .map(p => [p.user.uuid, { name: p.user.display_name, state: p.state }]))

const reviewChanges = (before, after) => [
  ...Object.entries(after).filter(([u, r]) => before[u]?.state !== r.state).map(([, r]) => `- **${r.name}** ${REVIEW[r.state] || r.state}`),
  ...Object.entries(before).filter(([u]) => !after[u]).map(([, r]) => `- **${r.name}** withdrew their ${r.state === 'approved' ? 'approval' : 'change request'}`)
]

async function scan ({ prev: prevAll, initial, since }) {
  const bb = await bitbucket.connect(repo)
  const open = await bb.openPullRequests(opts.roles)
  const sections = []
  const next = {}
  for (const pr of open) {
    const prev = prevAll[pr.id]
    const seen = new Set(prev?.comments || [])
    const comments = (await bb.comments(pr.id)).filter(c => !c.deleted && !c.pending)
    const byId = new Map(comments.map(c => [c.id, c]))
    const reviews = reviewsOf(pr, bb.me)
    const entry = { title: pr.title, url: pr.links?.html?.href, branch: pr.source?.branch?.name, comments: comments.map(c => c.id), reviews }
    next[pr.id] = entry
    let lines
    if (initial) {
      const r = Object.values(reviews).map(x => `${x.name} ${REVIEW[x.state] || x.state}`).join(', ')
      const shown = comments.slice(-20)
      lines = [
        `Reviews: ${r || 'none yet'} · ${comments.length} comment${comments.length === 1 ? '' : 's'}${comments.length > shown.length ? ` (last ${shown.length} shown)` : ''}`,
        ...shown.map(c => commentLine(c, byId, bb.me))
      ]
    } else {
      const fresh = comments.filter(c => c.user?.uuid !== bb.me.uuid && !seen.has(c.id) && Date.parse(c.created_on) > since)
      lines = [...fresh.map(c => commentLine(c, byId, bb.me)), ...reviewChanges(prev?.reviews || {}, reviews)]
      const learnable = fresh.map(c => reviewComment(c, byId, bb.me)).filter(Boolean)
      if (learnable.length) hooks.emit('review_comments', { pr: pr.id, prTitle: pr.title, url: entry.url, branch: pr.source?.branch?.name, state: pr.state, slug: bb.slug, comments: learnable })
    }
    if (lines.length) sections.push({ id: pr.id, text: `${prHead(pr.id, entry)}\n${lines.join('\n')}` })
  }
  for (const [id, p] of Object.entries(prevAll)) {
    if (next[id]) continue
    const pr = await bb.pullRequest(id).catch(e => e.status === 404 ? null : Promise.reject(e))
    if (pr && CLOSED[pr.state]) sections.push({ id, text: `${prHead(id, p)}\n- ${CLOSED[pr.state]}${pr.closed_by ? ` by **${pr.closed_by.display_name}**` : ''}` })
    if (pr && CLOSED[pr.state]) hooks.emit('pr_closed', { pr: Number(id), state: pr.state, branch: p.branch, by: pr.closed_by?.display_name || '' })
  }
  if (!sections.length) return { prs: next }
  const head = initial
    ? `${MARK} · started watching ${open.length} open PR${open.length === 1 ? '' : 's'} in ${bb.slug}`
    : `${MARK} · new activity on ${sections.length} PR${sections.length === 1 ? '' : 's'}`
  return { prs: next, message: clip(`${head}\n\n${sections.map(s => s.text).join('\n\n')}`, 40_000), ids: sections.map(s => s.id) }
}

const watcher = createWatcher({
  key: 'prwatch',
  title: 'PR Watch',
  opts,
  repo,
  failTitle: 'PR watcher cannot check Bitbucket',
  updateTitle: 'PR update',
  scan
})

export const { status, setEnabled, check, start } = watcher
