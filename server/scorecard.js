// A task's scorecard, shown on its card in the chat above the activity log: how the agent's work went, each number
// next to what is typical for the builder tasks of the last 7 days. All of it from what already happened:
//   the task's own record   reports, code-review and QA rounds, commits, signs it took long, commits past the gate,
//                           Jira moves and worklogs (tasks.json)
//   its chat's tool calls   the audit log: every call the guard saw, what it blocked, what needed the user's OK
//   its chat's cost         the SDK's own cost report for the session
//   its PR's reviewers      Bitbucket comments by others asking for changes, before and after Agent Hub's push
import fs from 'node:fs'
import path from 'node:path'
import * as bitbucket from './bitbucket.js'
import { config, dataDir } from './config.js'
import { commentIntent } from './prwatch.js'

export const WINDOW_DAYS = 7
const DAY = 864e5
const median = list => {
  const s = list.filter(Number.isFinite).sort((a, b) => a - b)
  if (!s.length) return null
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const lines = (t, re) => (t.log || []).filter(l => re.test(l.text || ''))
const lastAt = t => Math.max(t.createdAt || 0, ...(t.log || []).map(l => l.at || 0))
export const isBuilderTask = t => ['ticket', 'pr-comments', 'pr-work'].includes(t.kind) && !!t.firstStartedAt

// ---------- the audit log, counted per chat ----------
// One entry per tool call the guard saw (no decision: let through; read: a plain SQL read; ask-rule: it asked the
// user; blocked: refused), one per answer to an approval (allow, always, deny), and Agent Hub's own actions (user-send:
// the user's tap or words; auto: Agent Hub by itself, such as a Jira move).
const CALL = new Set([undefined, 'read', 'ask-rule', 'blocked'])
const ANSWER = new Set(['allow', 'always', 'deny'])
const toolName = t => String(t || '').replace(/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/, '$2 ($1)')
export function countAudit (entries) {
  const by = new Map()
  for (const e of entries) {
    if (!e?.chatId) continue
    if (!by.has(e.chatId)) by.set(e.chatId, { calls: 0, blocked: 0, askedYou: 0, youSaidNo: 0, onYourBehalf: 0, auto: 0, tools: {} })
    const c = by.get(e.chatId)
    if (CALL.has(e.decision)) {
      c.calls++
      if (e.decision === 'blocked') c.blocked++
      const name = toolName(e.tool)
      c.tools[name] = (c.tools[name] || 0) + 1
    } else if (ANSWER.has(e.decision)) {
      c.askedYou++
      if (e.decision === 'deny') c.youSaidNo++
    } else if (e.decision === 'user-send') c.onYourBehalf++
    else if (e.decision === 'auto') c.auto++
  }
  for (const c of by.values()) {
    c.top = Object.entries(c.tools).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, n]) => ({ name, n }))
    delete c.tools
  }
  return by
}
// read again only when the file grew
let auditCache = { size: -1, by: new Map() }
export function auditByChat (file = path.join(dataDir, 'audit.jsonl')) {
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0
  if (size !== auditCache.size) {
    const entries = size ? fs.readFileSync(file, 'utf8').split('\n').map(l => { try { return l && JSON.parse(l) } catch { return null } }) : []
    auditCache = { size, by: countAudit(entries) }
  }
  return auditCache.by
}

// ---------- one task ----------
const qaStatus = t => {
  const now = t.result?.qa?.status || ''
  if (now && now !== 'not-run') return now
  return t.qaLast || ((t.qaRuns || 0) > 0 ? 'unknown' : now)
}
export const qaStatusOf = qaStatus
export function taskMetrics (t, { cost = 0, tools = null } = {}) {
  const commits = (t.commits || []).filter(c => !c.outside) // a commit the user made by hand is not the agent's
  const reports = lines(t, /^Report: /).map(l => l.text.match(/^Report: (\w+)/)?.[1])
  const m = {
    cost: Math.round((cost || 0) * 100) / 100,
    reports: reports.length,
    asked: reports.filter(s => s === 'question').length,
    blocked: reports.filter(s => s === 'blocked').length,
    changedCode: !!(t.result?.files?.length || commits.length),
    reviewRounds: t.reviewRounds || 0,
    // the last real QA verdict: a later report for a round without code change says "not-run", though QA ran before.
    // Unknown when QA ran but its verdict was not kept (tasks from before qaLast).
    qa: { status: qaStatus(t), runs: t.qaRuns || 0 },
    commentRounds: lines(t, /^\d+ new comment\(s\) from /).length,
    // reviewers asking for more after Agent Hub's first push: the comment rounds the PR watcher brought back since then
    reviewAfterPush: commits[0] ? lines(t, /^\d+ new comment\(s\) from /).filter(l => l.at > commits[0].at).length : null,
    tookLong: lines(t, /^Taking long: /).map(l => l.text.replace(/^Taking long: /, '')),
    pastGate: (t.gateOverrides || []).map(g => g.why),
    limitPauses: lines(t, /^Paused by the usage limit/).length,
    restarts: t.restarts || 0,
    commits: commits.length,
    lessonsCaught: [...(t.lessonCatches || [])], // review lessons whose mistake code-review caught in this diff
    reviewer: (t.reviewers || []).at(-1) || null, // the model of the last code-review round, and why
    byHand: (t.commits || []).length - commits.length,
    minutesToCommit: commits[0] && t.firstStartedAt ? Math.max(0, Math.round((commits[0].at - t.firstStartedAt) / 60e3)) : null,
    jira: { moves: (t.jiraMoves || []).map(m => ({ to: m.to, auto: !!m.auto })), logged: (t.worklogs || []).map(w => w.timeSpent), comments: (t.jiraComments || []).map(c => ({ url: c.url, mentions: c.mentions || [] })) },
    tools: tools || { calls: 0, blocked: 0, askedYou: 0, youSaidNo: 0, onYourBehalf: 0, auto: 0, top: [] }
  }
  return withOwn(t, m)
}

// ---------- the builder's own part ----------
// Once the user writes in a task's chat, what follows is led by them: their questions, a new ask, a run they share.
// The score covers the builder's work up to that point (t.you, kept by tasks.js: the user's first message, or the end
// of the turn they wrote in when the builder had not reported yet); what came after is shown on the card, not scored.
// A task the user never wrote in is scored whole. For a task from before the cut was kept, tasks.js found it once
// from the chat's history, with the cost before it estimated from the session's token use (estimated).
function withOwn (t, m) {
  const y = t.you
  if (!y?.at) return { ...m, own: null, after: null }
  const before = re => lines(t, re).filter(l => (l.at || 0) <= y.at)
  const reports = before(/^Report: /).map(l => l.text.match(/^Report: (\w+)/)?.[1])
  const own = {
    at: y.at,
    estimated: !!y.estimated,
    cost: Math.round(Math.min(y.cost ?? m.cost, m.cost) * 100) / 100,
    reports: reports.length,
    asked: reports.filter(x => x === 'question').length,
    blocked: reports.filter(x => x === 'blocked').length,
    changedCode: !!y.changedCode,
    reviewRounds: Math.min(y.reviewRounds || 0, m.reviewRounds),
    qa: { status: y.qa || '', runs: Math.min(y.qaRuns || 0, m.qa.runs) },
    tookLong: before(/^Taking long: /).map(l => l.text.replace(/^Taking long: /, ''))
  }
  const after = {
    messages: t.youMessages || 0,
    reports: m.reports - own.reports,
    reviewRounds: m.reviewRounds - own.reviewRounds,
    qaRuns: m.qa.runs - own.qa.runs,
    cost: Math.round((m.cost - own.cost) * 100) / 100
  }
  return { ...m, own, after }
}
// what the score and "typical" read: the builder's own part when the user wrote in its chat, else the whole task
export const scored = m => m?.own ? { ...m, ...m.own } : m

// what is typical: the builder tasks with activity in the last WINDOW_DAYS days
export function typical (tasks, metricsOf, now = Date.now()) {
  const recent = tasks.filter(t => isBuilderTask(t) && lastAt(t) >= now - WINDOW_DAYS * DAY).map(t => scored(metricsOf(t)))
  const code = recent.filter(m => m.changedCode)
  const qaRan = code.filter(m => m.qa.status && !['not-run', 'unknown'].includes(m.qa.status))
  return {
    days: WINDOW_DAYS,
    tasks: recent.length,
    cost: median(recent.map(m => m.cost)),
    toolCalls: median(recent.map(m => m.tools.calls)),
    reviewRounds: median(code.map(m => m.reviewRounds)),
    minutesToCommit: median(recent.map(m => m.minutesToCommit ?? NaN)),
    asked: { n: recent.filter(m => m.asked).length, of: recent.length },
    tookLong: { n: recent.filter(m => m.tookLong.length).length, of: recent.length },
    qaPassed: { n: qaRan.filter(m => m.qa.status === 'passed').length, of: qaRan.length }
  }
}

// ---------- its PR's reviewers ----------
// Comments by others (not the user, not an app, not deleted) that ask for something, by commentIntent: the same
// reading the PR watcher uses to send comments to a builder. "After the push": created after Agent Hub's first
// commit on the task, so for a review-fix task the comments that came back after its fix.
// A review whose first line gives the verdict "OK to merge" (or LGTM, Approved, good to go) approves the PR, even when
// it goes on to list what was fixed: commentIntent alone reads those words as work.
const verdictLine = raw => String(raw || '').replace(/[*_`#>]/g, '').trim().split('\n')[0].trim()
const SAYS_OK = /^(review\b[^:]*:\s*)?((ok(ay)?|good|fine|ready|safe)\s+(to|for)\s+(be\s+)?merged?\b|lgtm\b|approved?\b|good\s+to\s+go\b|ship\s+it\b)/i
const UNLESS = /\b(but|however|once|before|unless|except|if|after|though)\b|\?/i // "LGTM, but…", "OK to merge once…"
export const approves = raw => { const line = verdictLine(raw); return SAYS_OK.test(line) && !UNLESS.test(line) }
export function reviewOf (comments, me, firstPushAt) {
  const byId = new Map(comments.map(c => [c.id, c]))
  const theirs = comments.filter(c => !c.deleted && !c.pending && c.user?.uuid !== me?.uuid && c.user?.type !== 'app_user')
  const ok = theirs.filter(c => approves(c.content?.raw))
  const asks = theirs.filter(c => !approves(c.content?.raw) && commentIntent(c.content?.raw, { reply: !!c.parent && byId.has(c.parent.id), inline: !!c.inline }) === 'work')
  return {
    comments: theirs.length,
    asks: asks.length,
    asksAfterPush: firstPushAt ? asks.filter(c => Date.parse(c.created_on) > firstPushAt).length : null,
    okToMerge: [...new Set(ok.map(c => c.user?.display_name).filter(Boolean))],
    reviewers: [...new Set(theirs.map(c => c.user?.display_name).filter(Boolean))]
  }
}
const prCache = new Map() // PR number → { at, comments, me }
const PR_TTL = 10 * 60e3
async function prReview (t, repo) {
  const n = Number(t.pr)
  let hit = prCache.get(n)
  if (!hit || Date.now() - hit.at > PR_TTL) {
    const bb = await bitbucket.connect(repo)
    hit = { at: Date.now(), comments: await bb.comments(n), me: bb.me }
    prCache.set(n, hit)
  }
  const firstPush = (t.commits || []).filter(c => !c.outside)[0]?.at || null
  return { pr: n, url: t.prUrl || '', ...reviewOf(hit.comments, hit.me, firstPush), checkedAt: hit.at }
}

// The card's whole scorecard. The PR part is left out (with the reason) when Bitbucket can't be read.
// ---------- the score: 0 to 100 ----------
// Points for what matters, the reviewers' verdict most. A part that doesn't apply (no code changed, nothing pushed
// yet) is left out and the rest is scaled to 100, so every score reads the same way. Only a task with a report gets
// one. afterPush: reviewers' change requests after Agent Hub's first push (Bitbucket's count when it is known).
export const GRADES = [[85, 'Great'], [70, 'Good'], [50, 'Fair'], [0, 'Poor']]
export function scoreOf (whole, ty, { afterPush = whole.reviewAfterPush } = {}) {
  // the builder's own part (before the user wrote in its chat); the commits and what reviewers said after the push
  // are about what shipped, so they count whole
  const m = scored(whole)
  if (!m.reports) return null
  const parts = []
  const add = (key, label, max, got, why) => parts.push({ key, label, max, got, why })
  if (m.commits && afterPush != null) add('review', 'Reviewers after the push', 30, afterPush === 0 ? 30 : afterPush === 1 ? 15 : 0, afterPush === 0 ? 'no change requests after the push' : `${afterPush} change request${afterPush === 1 ? '' : 's'} after the push`)
  if (m.changedCode) {
    if (m.qa.status !== 'unknown') add('qa', 'QA', 20, m.qa.status === 'passed' ? 20 : 0, m.qa.status === 'passed' ? 'passed' : `QA ${m.qa.status || 'not run'}`)
    add('rounds', 'code-review rounds', 10, m.reviewRounds <= 1 ? 10 : m.reviewRounds === 2 ? 5 : 0, `${m.reviewRounds} round${m.reviewRounds === 1 ? '' : 's'}`)
  }
  if (m.commits) add('gate', 'Commit gate kept', 10, m.pastGate.length ? 0 : 10, m.pastGate.length ? 'committed before review or QA passed' : 'nothing committed past the checks')
  add('autonomy', 'Worked on its own', 15, m.asked === 0 ? 15 : m.asked === 1 ? 8 : 0, m.asked ? `asked you ${m.asked === 1 ? 'once' : `${m.asked} times`}` : 'never had to ask')
  const ratio = ty?.cost ? m.cost / ty.cost : 1
  add('cost', 'Cost', 10, ratio <= 1 ? 10 : ratio <= 2 ? 5 : 0, ty?.cost ? `${Math.round(ratio * 100)}% of the typical task${m.own?.estimated ? ' (estimated)' : ''}` : 'nothing to compare with yet')
  add('pace', 'No stalls', 5, m.tookLong.length ? 0 : 5, m.tookLong.length ? `${m.tookLong.length} sign${m.tookLong.length === 1 ? '' : 's'} it took long` : 'no signs it took long')
  const max = parts.reduce((n, x) => n + x.max, 0)
  const score = Math.round(parts.reduce((n, x) => n + x.got, 0) / max * 100)
  return { score, grade: GRADES.find(([min]) => score >= min)[1], parts, scoredTo: whole.own ? { at: whole.own.at, estimated: whole.own.estimated, ...whole.after } : null }
}

// The average score of the builder tasks with a report and activity in the last WINDOW_DAYS days, and the days before
export function weekly (tasks, metricsOf, ty, now = Date.now()) {
  const span = WINDOW_DAYS * DAY
  const avg = (from, to) => {
    const scores = tasks.filter(t => isBuilderTask(t) && t.result && lastAt(t) >= from && lastAt(t) < to)
      .map(t => scoreOf(metricsOf(t), ty)?.score).filter(Number.isFinite)
    return { avg: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null, n: scores.length }
  }
  return { days: WINDOW_DAYS, now: avg(now - span, now + 1), before: avg(now - 2 * span, now - span) }
}

export async function forTask (t, { tasks, costOf, repo = config.repos.find(r => r.name === config.prWatch?.repo) || config.repos[0], now = Date.now() }) {
  const audit = auditByChat()
  const metricsOf = x => taskMetrics(x, { cost: costOf(x), tools: audit.get(x.chatId) })
  let pr = null
  if (t.pr) {
    try { pr = await prReview(t, repo) } catch (e) { pr = { pr: Number(t.pr), error: `Bitbucket: ${e.message}` } }
  }
  const metrics = metricsOf(t)
  const ty = typical(tasks, metricsOf, now)
  return {
    metrics, typical: ty, pr,
    score: scoreOf(metrics, ty, { afterPush: pr && !pr.error && pr.asksAfterPush != null ? pr.asksAfterPush : metrics.reviewAfterPush }),
    week: weekly(tasks, metricsOf, ty, now)
  }
}
