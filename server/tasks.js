// The task flow: one chat and one worktree per task, up to `slots` builders at once.
//   - New review comments on the user's open PRs start a task by themselves (the PR watcher's review_comments).
//   - Tickets newly assigned to the user wait for Start, except ones labelled ai-ready, which start by themselves.
//   - A question someone asks the user in Google Chat goes to the answer agent first (see "asks"), not a builder.
// The builder checks each point, fixes the real ones, runs code-review and the qa agent, and stops before committing.
// Commit & push, Post reply and Open PR are done here, in code, only when the user taps them or types them in that
// task's chat. Nothing else leaves this machine.
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import * as agent from './agent.js'
import * as bitbucket from './bitbucket.js'
import * as L from './brain/lessons.js'
import { CHROME_NOTE } from './brain/prompts.js'
import { config, root } from './config.js'
import * as git from './git.js'
import * as jira from './jira.js'
import { notify } from './notify.js'
import { dbQueryTool, isDatabase, mcpServersFor } from './dbtools.js'
import { append, load, save } from './store.js'
import { describe as describeLocal, toLocal } from './tolocal.js'
import { shortTitle } from './watcher.js'

const cfg = {
  enabled: true,
  slots: 2, // builders at once
  minFreeGb: 3, // a second builder starts only with this much memory free
  model: config.brain?.models?.builder || 'claude-opus-5-5',
  prComments: true, // new review comments start a task by themselves
  aiReady: true, // tickets labelled ai-ready start by themselves
  jiraEveryMinutes: 5,
  maxRounds: 3,
  prReviewers: [],
  notifyCostUsd: 20, // a phone notification when a task's cost passes this (a warning, not a cap)
  // "Tell the team": posted to the Google Chat webhook in this file when the user taps it after opening a PR
  teamWebhookFile: path.join(os.homedir(), '.claude', 'gchat_webhook'),
  teamMessage: '📦 New PR for review\n\n{title}\n{url}',
  switchAccountOnLimit: true, // a usage limit switches the Claude account (cswap) instead of waiting
  subagentModel: 'sonnet', // the qa agent and code-review's reviewers
  // the MCP servers a task session may use (the user's and the repo's); claude.ai connectors are left out. None starts
  // with the session: the databases are reached through db_query (dbtools.js), each started on its first query, and
  // the servers in lazyMcp are added when the qa agent starts (agent.js)
  mcp: ['staging', 'postgres', 'postgres_fams_prod', 'postgres_tadweer', 'postgres_iwmp', 'postgres_iwmp_prod', 'playwright'],
  lazyMcp: ['playwright'],
  // a task chat quiet this long whose conversation passed freshAboveTokens goes on in a new session (freshIfStale)
  freshAfterMinutes: 60,
  freshAboveTokens: 150_000,
  // the answer agent: a question from Google Chat answered read-only on develop before any builder (see "asks")
  askModel: 'claude-sonnet-5-5',
  askMaxTurns: 40, // steps per turn; it hands back "needs a builder" when that is not enough
  askSlots: 1, // questions answered at once, beside the builders' slots
  askMcp: ['staging', 'postgres', 'postgres_fams_prod'], // databases it may read (one SELECT at a time)
  ...config.tasks
}
const repo = config.repos.find(r => r.name === (cfg.repo || config.prWatch.repo)) || config.repos[0]
const http = (status, message) => Object.assign(new Error(message), { status })

// Commit messages as the repo's commit-msg hook (.husky/commit-msg, requiredPattern) accepts them: the type first. A
// "tenant=x " in front (the commit skill's form, which the hook rejects) is moved out, since it belongs in a PR title,
// and "#time 1h30m" becomes "#time 1h 30m" (the team's form, which Jira's smart commits read).
let hookRule
function commitRule () {
  if (hookRule) return hookRule
  try {
    const src = fs.readFileSync(path.join(repo.path, '.husky', 'commit-msg'), 'utf8')
    const pattern = src.match(/requiredPattern="([^"]+)"/)?.[1]
    if (pattern) hookRule = new RegExp(pattern)
  } catch {}
  hookRule ||= /^(feat|fix|style|refactor|test|docs|chore|build|ci|revert): .+$/
  return hookRule
}
export function commitMessage (text) {
  const raw = String(text || '').trim().split('\n')[0].trim()
  const tenant = raw.match(/^tenant=(\S+)\s+/)?.[1] || ''
  const message = raw.replace(/^tenant=\S+\s+/, '')
    .replace(/#time\s+((?:\d+(?:\.\d+)?[wdhm])+)(?=\s|$)/g, (_, t) => `#time ${t.match(/\d+(?:\.\d+)?[wdhm]/g).join(' ')}`)
  return { message, tenant, ok: commitRule().test(message) }
}
const COMMIT_HELP = 'The repo\'s commit-msg hook needs one line that starts with the type, like "fix: fm-7688 #time 1h 30m <what changed>" (types: feat, fix, style, refactor, test, docs, chore, build, ci, revert).'
const short = () => Math.random().toString(36).slice(2, 8)

let st = { tasks: [], tickets: [], seenTickets: null, ticketsAt: 0, ticketsError: '', ...load('tasks.json', {}) }
let emitTimer
function changed () {
  save('tasks.json', st)
  clearTimeout(emitTimer)
  emitTimer = setTimeout(() => agent.bus.emit('event', { type: 'tasks', data: status() }), 100).unref()
}
const find = id => st.tasks.find(t => t.id === id)
const must = id => find(id) || (() => { throw http(404, 'Task not found') })()
const taskOfChat = chatId => st.tasks.find(t => t.chatId === chatId)
const log = (t, text) => { (t.log ||= []).push({ at: Date.now(), text }); if (t.log.length > 40) t.log.shift() }
const freeGb = () => os.freemem() / 1024 ** 3
// a task that is finished but keeps its chat, so more comments on the same PR land in the same place
const LIVE = ['offered', 'queued', 'running', 'ready', 'question', 'blocked', 'failed', 'done']

// ---------- what the user and the UI see ----------

// Commit & push needs code-review and the qa agent to have run after the last code change, and QA to have passed.
// force: the user may still commit when only that is missing (they confirm it); never without a report.
function gate (t) {
  const r = t.result
  const chat = agent.getChat(t.chatId)
  if (!r) return { ok: false, why: 'The builder has not reported yet' }
  if (!r.files?.length) return { ok: false, why: 'Nothing to commit', nothing: true }
  if (r.committed) return { ok: false, why: `Committed as ${r.committed}`, done: true }
  const changedAt = chat?.codeChangedAt || 0
  if ((t.reportedAt || 0) < changedAt) return { ok: false, why: 'The code changed after the builder\'s last report; it must review, test and report again' }
  if ((chat?.reviewedAt || 0) < changedAt) return { ok: false, why: 'code-review has not run since the last code change', force: true }
  if ((chat?.qaAt || 0) < changedAt) return { ok: false, why: 'The qa agent has not run since the last code change', force: true }
  const qa = r.qa?.status || 'not-run'
  if (qa !== 'passed' && !(qa === 'not-run' && !changedAt)) return { ok: false, why: `QA ${qa}${r.qa?.summary ? `: ${r.qa.summary}` : ''}`, force: true }
  return { ok: true }
}

const busyChat = t => ['running', 'waiting'].includes(agent.getChat(t.chatId)?.status)

// The phase a working task is in, from its tool calls (agent.js reports each one): what the card shows instead of
// a bare "Working". code-review and QA hold until the next code change, QA's end or a report, so the tool calls
// inside them (their sub-agents, the reviewers' reads) do not flicker the phase.
const STICKY = new Set(['code-review', 'QA'])
function phaseOf (tool, input = {}) {
  if (tool === 'Skill' && /(^|:)code-review$/.test(input.skill || '')) return 'code-review'
  if (/^(Agent|Task)$/.test(tool) && /^qa$/i.test(input.subagent_type || '')) return 'QA'
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return 'Changing code'
  if (/^mcp__(postgres|staging)/.test(tool) || /^mcp__(tasks|brain)__db_query$/.test(tool)) return 'Querying the database'
  if (/^mcp__(playwright|claude-in-chrome)__/.test(tool)) return 'Checking in the browser'
  if (tool === 'Bash' && /\b(jest|vitest|npm\s+(run\s+)?test|eslint|prettier|lint)\b/.test(input.command || '')) return 'Running tests and lint'
  if (/^(Read|Grep|Glob)$/.test(tool) || tool === 'mcp__tasks__jira_issue') return 'Reading'
  return null
}
function setPhase (t, phase) {
  if (t.phase === phase) return
  if (phase === 'code-review') t.reviewRounds = (t.reviewRounds || 0) + 1
  if (phase === 'QA') t.qaRuns = (t.qaRuns || 0) + 1
  Object.assign(t, { phase, phaseAt: Date.now() })
  changed()
}
agent.hooks.on('tool', ({ chatId, tool, input, sub }) => {
  const t = taskOfChat(chatId)
  if (!t || sub) return
  const p = phaseOf(tool, input)
  if (!p) return
  if (STICKY.has(t.phase) && !STICKY.has(p) && p !== 'Changing code') return
  setPhase(t, p)
})
agent.hooks.on('tool_done', ({ chatId, tool, sub }) => {
  const t = taskOfChat(chatId)
  if (t && !sub && t.phase === 'QA' && /^(Agent|Task)$/.test(tool)) setPhase(t, 'Working')
})
const phaseLabel = t => !t.phase ? '' : t.phase === 'code-review' ? `code-review, round ${t.reviewRounds || 1}` : t.phase === 'QA' && (t.qaRuns || 0) > 1 ? `QA, run ${t.qaRuns}` : t.phase
// the comments' text stays on the server (it is in the chat); the UI gets counts
const view = ({ runComments, newComments, ...t }) => ({
  ...t,
  comments: t.commentIds?.length || 0,
  waitingComments: newComments?.length || 0,
  gate: gate(t),
  chatStatus: agent.getChat(t.chatId)?.status || '',
  working: busyChat(t),
  phaseLabel: busyChat(t) ? phaseLabel(t) : '',
  costUsd: Math.round((agent.getChat(t.chatId)?.costUsd || t.costUsd || 0) * 100) / 100,
  canTellTeam: !!t.pr && !t.toldTeamAt && fs.existsSync(cfg.teamWebhookFile),
  merge: mergeState(t),
  ticketKey: ticketOf(t),
  jira: jira.hasToken()
})

export function status () {
  const open = new Map(st.tasks.filter(t => t.ticket && LIVE.includes(t.status)).map(t => [t.ticket, t.id]))
  const prs = load('prwatch.json', {}).prs || {}
  const b = agent.browserStatus()
  const title = id => taskOfChat(id)?.title || agent.getChat(id)?.title || 'a chat'
  return {
    enabled: cfg.enabled,
    slots: cfg.slots,
    minFreeGb: cfg.minFreeGb,
    freeGb: Math.round(freeGb() * 10) / 10,
    autoStart: { prComments: cfg.prComments, aiReady: cfg.aiReady },
    browser: { chatId: b.chatId, title: b.chatId ? title(b.chatId) : '', since: b.since, waiting: b.waiting.map(title) },
    tasks: st.tasks.slice(0, 80).map(view),
    queue: queueOrder().map(t => t.id), // the order queued tasks will run in
    tickets: st.tickets.map(k => ({ ...k, taskId: open.get(k.key) || '', pr: openPrFor(k.key, prs) })),
    ticketsAt: st.ticketsAt,
    ticketsError: st.ticketsError,
    jira: jira.hasToken()
  }
}

// ---------- the builder's session ----------

const TASK_NOTE = `You are a builder in Agent Hub's task flow. You work on one task in this chat and this git worktree. The user reads this chat on their phone and decides everything that leaves this machine.

Rules:
- Never commit, stash or push, never post to Bitbucket, never change Jira, never message anyone: the system blocks these. Agent Hub commits exactly the files you list in report_result, pushes, posts your reply drafts and opens PRs, but only when the user taps the button or types it in this chat.
- node_modules is already installed here (a link to a shared install). Never run npm ci or npm install.
- Before each phase (reading code, writing code, querying the database), check the available skills and invoke every one that fits (fams-frontend, fams-framework, fams-database and the rest), and follow it. Search inside the folder you need, not the whole repo, and keep tool output short (tail, grep).
- Before you report a code change as ready, both of these must have run after your last code change, in this order. Agent Hub checks it, and Commit & push stays off until they have:
  1. The code-review skill (Skill code-review with args "medium") on your uncommitted diff, also checked against the review lessons for the files you changed: run node "${path.join(root, 'scripts', 'lessons.mjs').split(path.sep).join('/')}" --diff . and pass what it prints to the review (a repeat of any lesson is a finding). Fix every "must fix" and "could break" finding, then run it again. Do not change code for a "check intent" finding or a design question: put it to the user (a your-call point, or status question). A suggestion to add a test is not a reason for another round: add the test if it is cheap, without running code-review again for a test-only change.
  2. The qa agent (Agent tool, subagent_type "qa"), once, at the end, after code-review is clean: not after each fix. Give it a short brief: the changed files, the points or acceptance criteria, and what to check. Tell it that the dev servers on localhost:3000 and :5173 run the user's main checkout, not this worktree. For a frontend change it starts this worktree's own Vite with one command, node "${path.join(root, 'scripts', 'qa-worktree.mjs').split(path.sep).join('/')}" start <this worktree's path>, which prints the port and the Playwright route that sends the app's :5173 requests there (no route = the BEFORE pass), and stops it afterwards with the same command and stop. Its saved "Worktree A/B UI pass" memory covers the rest; it should not build its own setup. For a small frontend-only change that a unit test covers (the test fails on the old code and passes on the fix), tell it to run lint, the relevant tests and the tiers that need no browser, and to skip the browser pass; run the browser pass when the ticket is about what the screen shows or does and no test covers it. When QA fails, fix it and run code-review and qa again, because the fix is new code. A failure your change did not cause (the unchanged code fails the same way) is pre-existing: show the proof and do not fix it. QA that could not run (no dev server, no database) is blocked, never passed.
  Only source files in this worktree count as code changes: tests, docs and files elsewhere (scratch scripts, screenshots) do not. At most ${cfg.maxRounds} rounds of fix, review and QA. Then stop with status blocked: what still fails and what you tried.
- Sub-agents here run on Sonnet. There are no claude.ai connectors in this session: read Jira with jira_issue, and open a Figma link in the user's Chrome (Claude in Chrome) to look at a design.
- Databases: one tool, db_query (database + one read-only SELECT), in place of the mcp__postgres_*__query and mcp__staging__query tools; a database starts on its first query. Tell the qa agent to use db_query too. Its Playwright tools are added when it starts.
- End every turn in which you changed code, or were asked to, with report_result. It replaces your previous report, so it covers everything in this task not yet committed or replied to.
- Reply drafts are in the user's voice: short, specific and polite, one per review comment, with no mention of AI. Write {commit} where the commit hash goes; Agent Hub fills it in.
- The commit message is one line that starts with the type: <type>: <ticket> #time <duration> <message>, for example "fix: fm-7688 #time 1h 30m keep the drawer's event on up/down". The repo's commit-msg hook rejects anything else, so no tenant= in front (that goes only in a PR title, as tenant=<tenant> plus the commit message; the tenant comes from TENANT in this checkout's .env, iwmp when it is not set). Hours and minutes take a space: 1h 30m, never 1h30m.
${CHROME_NOTE}`

const jiraTools = () => !jira.hasToken() ? [] : [
  tool('jira_issue', 'Read one Jira issue, read-only and as the user: fields, description, links and the last comments.', { key: z.string(), comments: z.number().optional() },
    async a => { try { return text(await jira.issueText(a.key, Math.min(a.comments || 8, 20))) } catch (e) { return failed(e.message) } }),
  tool('jira_search', 'Search Jira with JQL, read-only and as the user. One line per issue.', { jql: z.string(), max: z.number().optional() },
    async a => {
      try {
        const issues = await jira.search(a.jql, ['summary', 'status', 'assignee', 'updated'], Math.min(a.max || 20, 50))
        return text(issues.map(i => `${i.key} ${i.fields.summary} · ${i.fields.status?.name} · ${i.fields.assignee?.displayName || 'nobody'} · ${config.jira.site}/browse/${i.key}`).join('\n') || 'No issues.')
      } catch (e) { return failed(e.message) }
    })
]
const text = s => ({ content: [{ type: 'text', text: s }] })
const failed = s => ({ content: [{ type: 'text', text: s }], isError: true })

const REPORT = {
  status: z.enum(['ready', 'question', 'blocked']).describe('ready: done, waiting for the user to check it; question: you need the user\'s decision; blocked: you cannot go on'),
  summary: z.string().describe('two or three sentences: what you found and what you did'),
  points: z.array(z.object({
    commentId: z.number().optional().describe('the review comment\'s id, for PR comments'),
    point: z.string().describe('the point in a few words'),
    verdict: z.enum(['fixed', 'already-fixed', 'not-an-issue', 'your-call', 'done', 'finding', 'pre-existing']),
    note: z.string().describe('what you did, or why not, with file:line evidence'),
    options: z.array(z.string().max(80)).max(4).optional().describe('for a your-call point: 2 to 4 short answers the user can tap, your recommended one first')
  })).describe('one per review comment point, acceptance criterion or finding'),
  files: z.array(z.string()).optional().describe('every file you changed, relative to the worktree root: exactly what Agent Hub will commit'),
  review: z.object({ ran: z.boolean(), summary: z.string() }).optional().describe('the code-review skill\'s result'),
  qa: z.object({ status: z.enum(['passed', 'failed', 'blocked', 'not-run']), summary: z.string() }).optional().describe('the qa agent\'s result'),
  replies: z.array(z.object({ commentId: z.number().optional().describe('the comment to reply to; none for a general PR comment'), text: z.string() })).optional().describe('reply drafts for PR review comments'),
  commitMessage: z.string().optional(),
  prTitle: z.string().optional().describe('for a ticket: tenant=<tenant> plus the commit message'),
  prDescription: z.string().optional().describe('for a ticket: what changed and why, how it was tested, the ticket link'),
  question: z.string().optional().describe('for status question: the question, with the options')
}

export async function onReport (chat, a) { // the builder's report_result (exported for tests)
  const t = taskOfChat(chat.id)
  if (!t) return failed('This chat has no task any more; nothing was recorded.')
  const files = [...new Set((a.files || []).map(f => f.replace(/\\/g, '/').replace(/^\.\//, '')))]
  const changedNow = new Set(await git.changedFiles(t.worktree).catch(() => []))
  const missing = files.filter(f => !changedNow.has(f))
  if (missing.length) return failed(`Not changed in this worktree: ${missing.join(', ')}. List only files you changed (paths from the worktree root), then report again.`)
  const c = agent.getChat(chat.id)
  const changedAt = c?.codeChangedAt || 0
  if (a.status === 'ready' && files.length) {
    if ((c?.reviewedAt || 0) < changedAt) return failed('Run the code-review skill on your diff first: it has not run since your last code change. Then run the qa agent, then report again.')
    if ((c?.qaAt || 0) < changedAt) return failed('Run the qa agent (Agent tool, subagent_type "qa") first: it has not run since your last code change. Then report again.')
    if (a.qa?.status === 'failed') return failed('QA failed, so this is not ready. Fix it (then code-review and qa again), or report status blocked with what still fails.')
    if (!a.commitMessage?.trim()) return failed(`Add commitMessage, then report again. ${COMMIT_HELP}`)
  }
  if (a.commitMessage?.trim()) {
    const cm = commitMessage(a.commitMessage)
    if (!cm.ok) return failed(`commitMessage "${cm.message.slice(0, 120)}" would be rejected. ${COMMIT_HELP}`)
    a.commitMessage = cm.message
    if (cm.tenant && !a.prTitle) a.prTitle = `tenant=${cm.tenant} ${cm.message}`
  }
  const size = await git.changeSize(t.worktree, files).catch(() => ({ added: 0, removed: 0 }))
  const unlisted = [...changedNow].filter(f => !files.includes(f))
  // replies already posted stay posted; a new report only replaces the ones still waiting
  const posted = (t.result?.replies || []).filter(x => x.postedAt)
  t.result = { ...a, files, size, unlisted, replies: [...posted, ...(a.replies || []).filter(x => x.text?.trim()).map(x => ({ ...x, id: short() }))], at: Date.now() }
  t.reportedAt = Date.now()
  t.reported = true
  changed()
  const noReplies = a.status === 'ready' && t.runKind === 'comments' && !a.replies?.length
  return text(`Reported${noReplies ? '. You gave no reply drafts: if the reviewers need answers, report again with replies' : ''}${unlisted.length ? `. Note: these changed files are not in files, so they will not be committed: ${unlisted.join(', ')}. If they are yours, report again with them; if they are leftovers (screenshots, logs), delete them.` : ''}. The user decides in this chat; you can stop now.`)
}

agent.registerKind('task', {
  note: () => TASK_NOTE + L.textFor('builder', { limit: 10, repoWide: true }),
  quiet: true, // tasks.js sends its own notifications
  noPosting: true,
  noCommits: true,
  postingWhy: 'Blocked: nothing leaves this machine from a task. Do not push, comment, open PRs, change Jira or message anyone. Put replies in report_result as drafts; Agent Hub posts them when the user says so.',
  maxTurnMinutes: 120,
  waitForDeps: true,
  subagentModel: cfg.subagentModel,
  lazyMcp: cfg.lazyMcp,
  options: chat => ({
    // only servers that are neither databases (db_query) nor added later (lazyMcp) start with the session
    mcpAllow: startingMcp(),
    allowedTools: ['mcp__tasks', 'mcp__claude-in-chrome'], // Chrome: limited in agent.js (look anywhere, act only on test sites)
    mcpServers: {
      tasks: createSdkMcpServer({
        name: 'tasks',
        version: '1.0.0',
        tools: [tool('report_result', 'Hand in your result: the verdict on each point, the files to commit, the code-review and QA results, reply drafts and the commit message. It replaces your previous report.', REPORT, a => onReport(chat, a)), dbQueryTool(tool, repo.path, cfg.mcp), ...jiraTools()].filter(Boolean)
      })
    }
  })
})
function startingMcp () {
  const servers = mcpServersFor(repo.path)
  return cfg.mcp.filter(n => !isDatabase(servers[n]) && !cfg.lazyMcp.includes(n))
}

// ---------- prompts ----------

const commentText = c => `--- comment ${c.id} by ${c.author}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''} · ${c.url}${c.parent ? `\n(replying to ${c.parent.author}: "${c.parent.text}")` : ''}\n${c.text}`

const PR_STEPS = `What to do:
1. Take each point on its own and check it against the code. Decide: fixed (a real issue: fix it), already-fixed (the code already handles it: say where), not-an-issue (the code is right as it is: give file:line evidence), or your-call (a product or design decision only the user can make: ask it). Never change code for a point the code shows is fine.
2. Fix the real issues.
3. If you changed code: the code-review skill, then the qa agent, as in your instructions.
4. Draft one reply per comment (commentId = that comment's id) and a commit message. Do not commit.
5. Call report_result.`

function prompt (t, { first, catchUp }) {
  const sync = catchUp?.dirty ? `\nNote: ${repo.remote}/${t.branch} has ${catchUp.behind} commit(s) this worktree does not have, and there are uncommitted changes here, so it was not updated. Bring them in with git merge ${repo.remote}/${t.branch} once your changes allow it.`
    : catchUp?.merged ? `\nThis worktree was just brought up to date with ${repo.remote}/${t.branch} (${catchUp.behind} new commit(s)).` : ''
  const comments = (t.runComments || []).map(commentText).join('\n\n')
  if (first && t.kind === 'pr-comments') {
    return `New review comments on the user's PR #${t.pr} "${t.prTitle}" (${t.prUrl}).
This worktree is a copy of the PR's source branch ${t.branch}, so the user's own checkout is not touched.${sync}

Comments (oldest first):
${comments}

${PR_STEPS}`
  }
  if (!first && t.runKind === 'comments') {
    return `New review comments on PR #${t.pr} "${t.prTitle}" (${t.prUrl}).${sync}

${comments}

${PR_STEPS}
Your report covers every point in this task not yet committed or replied to, the earlier ones too.`
  }
  if (!first && t.followUp) return `${t.followUp}${sync}`
  const brief = t.brief ? `

${t.briefFrom === 'ask' ? 'What the answer agent already found (read-only, on develop, from a question in Google Chat). Build on it; check what it did not check, but do not redo the rest:' : "The Brain's triage note (from today's plan, which the user approved):"}
${t.brief}` : ''
  if (first && t.kind === 'pr-work') {
    return `Work on the user's open PR #${t.pr} "${t.title}". This worktree is a copy of its source branch ${t.branch}; Agent Hub pushes to that branch when the user says so.${sync}${brief}

Do what the note asks, then the code-review skill and the qa agent as in your instructions, then call report_result (reply drafts only if there are review comments to answer). Do not commit.`
  }
  if (!first || t.kind !== 'ticket') return `Carry on with the task, then call report_result.${sync}`
  const tk = t.ticketInfo || {}
  const where = t.onRemote
    ? `This worktree is on the ticket's existing branch ${t.branch}, which already has work: read git log ${repo.remote}/${repo.baseBranch}..HEAD first and build on it.`
    : `This worktree is a new branch from ${repo.remote}/${repo.baseBranch}. Agent Hub pushes it as ${t.branch} when the user says so.`
  const head = `Ticket ${t.ticket} "${tk.summary || t.ticketTitle}" (${config.jira.site}/browse/${t.ticket}) · ${tk.type || 'issue'} · priority ${tk.priority || '-'}${tk.labels?.length ? ` · labels ${tk.labels.join(', ')}` : ''}.
${t.fromAsk ? 'The user started it from a question someone asked them in Google Chat.' : `It is assigned to the user; ${t.fromPlan ? "it is in today's plan, which the user approved" : t.auto ? 'it is labelled ai-ready, so it started by itself' : 'the user tapped Start'}.`}
${where}${brief}`
  if (t.mode === 'investigate') {
    return `${head}

Investigate only: find the cause with evidence (file:line, data from the database, logs) and say what the fix would be and where. Do not change any code. Read the ticket with jira_issue first (description, comments, linked tickets). Then call report_result with status ready, points = your findings (verdict finding), and no files. The user can tap Start fixing in this chat afterwards.`
  }
  return `${head}

1. Read the ticket with jira_issue: description, acceptance criteria, comments, linked tickets and Figma links. Post a short plan in this chat: what you will change, and where. If the ticket is unclear or needs a decision, call report_result with status question before writing code.
2. Build it.
3. The code-review skill, then the qa agent with the acceptance criteria (pass or fail per criterion, with evidence), as in your instructions.
4. Do not commit. Propose the commit message (the commit skill's format), the PR title (the commit message, which starts with tenant=) and the PR description (what changed and why, how it was tested, the ticket link).
5. Call report_result, with one point per acceptance criterion (verdict done, or your-call) and its QA evidence.`
}

// ---------- the queue: up to `slots` builders, one per branch, a second only with memory to spare ----------

const PRIORITY = { Highest: 0, High: 1, Medium: 2, Low: 3, Lowest: 4 }
// review comments on open PRs first, then the Brain's approved plan in its order, then the rest: ai-ready first, then by
// Jira priority; the oldest first among equals
const rank = t => (t.kind === 'pr-comments' ? 0 : 1e7) + (t.planOrder != null ? t.planOrder : 500) * 1e4 + (t.auto ? 0 : 1e3) + (PRIORITY[t.ticketInfo?.priority] ?? 2) * 10
let pumpTimer
// the queued tasks in the order they will run
const queueOrder = () => st.tasks.filter(t => t.status === 'queued').sort((a, b) => rank(a) - rank(b) || (a.queuedAt || 0) - (b.queuedAt || 0))

function pump () {
  clearTimeout(pumpTimer)
  if (!cfg.enabled) return
  const running = st.tasks.filter(t => t.status === 'running' && t.kind !== 'ask')
  let asking = st.tasks.filter(t => t.status === 'running' && t.kind === 'ask').length
  const queued = queueOrder()
  let later = false
  for (const t of queued) {
    if (t.kind === 'ask') {
      // the answer agent runs beside the builders, not in their slots: a lean, read-only session
      const wait = asking >= cfg.askSlots ? 'Waiting: the answer agent is on another question' : t.notBefore > Date.now() ? t.note || 'Waiting to try again' : ''
      if (wait) {
        if (t.note !== wait) { t.note = wait; changed() }
        later = true
        continue
      }
      asking++
      launchAsk(t)
      continue
    }
    let wait = ''
    if (running.length >= cfg.slots) wait = `Waiting for a free builder (${running.length} of ${cfg.slots} working)`
    else if (t.notBefore > Date.now()) wait = t.note || 'Waiting to try again'
    else if (t.branch && running.some(r => r.branch === t.branch)) wait = `Waiting: another task is working on ${t.branch}`
    else if (busyChat(t)) wait = 'Waiting: you are talking to the builder in its chat'
    else if (running.length && freeGb() < cfg.minFreeGb) wait = `Waiting for memory: ${freeGb().toFixed(1)} GB free, a second builder needs ${cfg.minFreeGb} GB`
    if (wait) {
      if (t.note !== wait) { t.note = wait; changed() }
      later = true
      continue
    }
    running.push(t)
    launch(t)
  }
  if (later) pumpTimer = setTimeout(pump, 60e3).unref() // the web server keeps the process alive, not this
}

function ticketBranch (key, info = {}) {
  const slug = String(info.summary || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 6).join('-')
  return `${/bug/i.test(info.type || '') ? 'bugfix' : 'feature'}/${key}${slug ? `-${slug}` : ''}`
}

async function launch (t) {
  t.status = 'running'
  t.firstStartedAt ||= Date.now() // for the daily report: start to first commit
  t.note = ''
  t.startedAt = Date.now()
  t.round = (t.round || 0) + 1
  t.reported = false
  t.reminded = false
  t.runKind = t.newComments?.length ? 'comments' : t.followUp ? 'followup' : 'start'
  if (t.newComments?.length) t.runComments = t.newComments
  t.newComments = []
  changed()
  try {
    let chat = agent.getChat(t.chatId)
    let catchUp = null
    if (!chat) {
      if (t.ticket && !t.branch) {
        // work already on a branch for this ticket goes on that branch, never a second one
        await git.fetchRemote(repo).catch(() => {})
        const w = await git.ticketWork(repo, t.ticket).catch(() => ({ branches: [] }))
        if (w.branches.length) Object.assign(t, { branch: w.branches[0].branch, onRemote: true })
        else Object.assign(t, { branch: ticketBranch(t.ticket, t.ticketInfo), onRemote: false })
      }
      chat = await agent.createChat({
        title: t.title, repo: repo.name, model: cfg.model, permissionMode: 'auto', worktree: true,
        branch: t.onRemote ? t.branch : undefined, kind: 'task', meta: { taskId: t.id }
      })
      Object.assign(t, { chatId: chat.id, worktree: chat.cwd })
      log(t, `Started in a new worktree on ${t.onRemote ? t.branch : `a new branch (to be pushed as ${t.branch})`}`)
    } else {
      // its worktree removed in a clean-up: back on the chat's own branch before the builder goes on
      const back = await agent.ensureFolder(chat.id)
      if (back) { t.worktreeRemoved = undefined; log(t, `Its worktree was removed earlier; brought it back on ${back}`) }
      if (t.onRemote) catchUp = await git.catchUp(t.worktree, repo.remote, t.branch).catch(() => null)
    }
    const first = !chat.started
    // a long conversation that went quiet: this round starts a new session from Agent Hub's summary (first stays
    // false, so the prompt is the follow-up one)
    if (!first) await freshIfStale(chat.id).catch(e => log(t, `Could not start a new session, so it carries on in the old one: ${e.message}`))
    if (!first) log(t, t.runKind === 'comments' ? `Working on ${t.runComments.length} new comment(s)` : 'Working again')
    changed()
    agent.send(chat.id, prompt(t, { first, catchUp }))
    t.followUp = ''
  } catch (e) {
    Object.assign(t, { status: 'failed', error: e.message })
    log(t, `Could not start: ${e.message}`)
    notify({ title: `Task could not start: ${t.title}`.slice(0, 60), body: e.message, url: '/#/tasks' })
  }
  changed()
}

const LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|limit · resets|overloaded/i
const SAY = { ready: 'ready for you', question: 'has a question', blocked: 'is blocked' }

agent.hooks.on('turn_end', ({ chatId, ok, text: last, stopped }) => {
  const t = taskOfChat(chatId)
  if (!t) return
  if (t.kind === 'ask') return askTurnEnd(t, { chatId, ok, last, stopped })
  if (t.reported) {
    // a report this turn: queue runs and the user's own follow-ups alike
    t.reported = false
    const r = t.result
    t.status = r.status
    t.finishedAt = Date.now()
    t.error = ''
    const fixed = r.points.filter(p => p.verdict === 'fixed' || p.verdict === 'done').length
    const ask = r.points.filter(p => p.verdict === 'your-call').length
    log(t, `Report: ${r.status}${r.points.length ? ` · ${r.points.length} point(s), ${fixed} fixed or done${ask ? `, ${ask} your call` : ''}` : ''}${r.qa ? ` · QA ${r.qa.status}` : ''}`)
    notify({ title: `${t.title} ${SAY[r.status] || r.status}`.slice(0, 60), body: r.status === 'question' && r.question ? r.question : r.summary, chatId })
  } else if (t.status === 'running') {
    if (stopped) {
      Object.assign(t, { status: 'question', finishedAt: Date.now() })
      log(t, 'Stopped')
    } else if (!ok && LIMIT.test(last || '') && (t.limitRetries || 0) < 4) {
      // the Claude account ran out: switch to another one with room (cswap) and carry on at once in the same chat,
      // or, when none has room, wait and try again
      t.limitRetries = (t.limitRetries || 0) + 1
      const resets = (last || '').match(/resets\s+([^\n(]+?)(\s*\(|$)/i)?.[1]?.trim()
      Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: Date.now() + 20 * 60e3, followUp: 'Carry on with the task from where you stopped, then call report_result.', note: `Paused: the Claude account hit its usage limit${resets ? ` (resets ${resets})` : ''}. Trying again in 20 minutes.` })
      log(t, `Paused by the usage limit${resets ? `, resets ${resets}` : ''}`)
      switchAccount().then(to => {
        if (!to || t.status !== 'queued') return
        Object.assign(t, { notBefore: Date.now() + 10e3, note: `Switched the Claude account to ${to}; carrying on.` })
        log(t, `Switched the Claude account to ${to}`)
        changed()
        setTimeout(pump, 11e3).unref()
      })
    } else if (!ok) {
      Object.assign(t, { status: 'failed', error: (last || 'The builder stopped').slice(0, 500), finishedAt: Date.now() })
      log(t, `Failed: ${t.error.slice(0, 200)}`)
      notify({ title: `Task failed: ${t.title}`.slice(0, 60), body: t.error, chatId })
    } else if (!t.reminded) {
      t.reminded = true
      try { agent.send(chatId, 'You ended without calling report_result. Call it now with your result (status question if you are asking the user something).') } catch {}
      return changed()
    } else {
      // it answered in prose twice: most likely a question for the user
      Object.assign(t, { status: 'question', finishedAt: Date.now(), result: t.result || { status: 'question', summary: (last || '').slice(0, 500), points: [], files: [], replies: [] } })
      log(t, 'Ended without a report')
      notify({ title: `${t.title} needs you`.slice(0, 60), body: last || 'The builder stopped without a report.', chatId })
    }
  }
  // comments that came in while it worked go in next, in the same chat
  if (t.newComments?.length && t.status !== 'queued') Object.assign(t, { status: 'queued', queuedAt: Date.now() })
  if (t.status !== 'running') t.phase = ''
  // a warning, never a cap: once per task, when its cost passes the line
  const cost = agent.getChat(chatId)?.costUsd || 0
  if (cfg.notifyCostUsd && cost >= cfg.notifyCostUsd && !t.costNotified) {
    t.costNotified = true
    notify({ title: `${t.title} has cost $${cost.toFixed(0)}`.slice(0, 60), body: `Past your $${cfg.notifyCostUsd} line. ${phaseLabel(t) || t.status}. Open the chat to see where it is, or stop it.`, chatId })
  }
  brainEvent(t)
  changed()
  pump()
})

// Switch to another Claude account with room (cswap's next-available), at most once every 10 minutes across tasks.
// It changes the account for every Claude session on this machine, as cswap does. Returns the new account, or ''.
let lastSwitch = 0
async function switchAccount () {
  if (!cfg.switchAccountOnLimit || Date.now() - lastSwitch < 10 * 60e3) return ''
  lastSwitch = Date.now()
  const run = args => new Promise(resolve => execFile('cswap', args, { windowsHide: true, timeout: 60e3 }, (e, out) => resolve(e ? null : out)))
  const active = out => { try { const j = JSON.parse(out); return j.activeAccountNumber ?? j.accounts?.find(a => a.active)?.number ?? null } catch { return null } }
  const before = active(await run(['list', '--json']))
  if (await run(['switch', '--strategy', 'next-available']) === null) return ''
  const list = await run(['list', '--json'])
  const now = active(list)
  if (now === null || now === before) return ''
  try { return JSON.parse(list).accounts.find(a => a.number === now)?.email?.replace(/@.*/, '') || `account ${now}` } catch { return `account ${now}` }
}

// What the Brain hears from tasks: the moments that can change the day's plan (brain/index.js listens).
function brainEvent (t) {
  const key = `${t.status}:${t.round}`
  if (t.brainSaid === key) return
  if (['question', 'blocked', 'failed'].includes(t.status)) {
    t.brainSaid = key
    agent.hooks.emit('task_event', { text: `Task ${t.title} is ${t.status}: ${t.status === 'question' ? t.result?.question || t.result?.summary || '' : t.error || t.result?.summary || ''}`.slice(0, 600) })
  } else if (t.status === 'ready' && t.result) {
    t.brainSaid = key
    agent.hooks.emit('task_event', { text: `Task ${t.title} is ready for the user to check: ${t.result.summary}`.slice(0, 600), low: true })
  }
}

agent.hooks.on('browser_wait', ({ chatId, holder }) => {
  const t = taskOfChat(chatId)
  if (t) { log(t, `QA is waiting for the browser: ${taskOfChat(holder)?.title || agent.getChat(holder)?.title || 'another session'} is testing`); changed() }
})
agent.hooks.on('browser_changed', () => changed())

agent.bus.on('event', e => {
  if (e.type !== 'chat_deleted') return
  const t = taskOfChat(e.data.id)
  if (!t) return
  Object.assign(t, { status: 'closed', chatId: null, closedAt: Date.now() })
  log(t, 'Its chat was deleted')
  changed()
  pump()
})

function newTask (fields) {
  const t = { id: `k-${short()}`, createdAt: Date.now(), queuedAt: Date.now(), log: [], newComments: [], commentIds: [], ...fields }
  st.tasks.unshift(t)
  if (st.tasks.length > 200) st.tasks = st.tasks.filter((x, i) => i < 200 || LIVE.includes(x.status))
  return t
}

// ---------- starting work ----------

// The PR watcher saw new comments by others on one of the user's open PRs (already filtered: not the user's own,
// not an app's, not a bare "ok" or "thanks").
agent.hooks.on('review_comments', j => {
  if (!cfg.enabled || !cfg.prComments) return
  const t = st.tasks.find(x => x.pr === j.pr && LIVE.includes(x.status) && (x.status === 'queued' || agent.getChat(x.chatId))) ||
    newTask({ kind: 'pr-comments', pr: j.pr, prTitle: j.prTitle, prUrl: j.url, branch: j.branch, onRemote: true, title: `#${j.pr} ${shortTitle(j.prTitle)}`.slice(0, 80), status: 'new' })
  const fresh = j.comments.filter(c => !t.commentIds.includes(c.id))
  if (!fresh.length) return
  t.commentIds.push(...fresh.map(c => c.id))
  t.newComments.push(...fresh)
  // a finished task (completed, or OK to merge) opens again in the same chat
  const reopened = t.status === 'done'
  if (reopened) t.okToMerge = undefined
  log(t, `${fresh.length} new comment(s) from ${[...new Set(fresh.map(c => c.author))].join(', ')}${reopened ? ': opened again' : ''}`)
  if (reopened) notify({ title: `PR #${j.pr} opened again`, body: `${[...new Set(fresh.map(c => c.author))].join(', ')} commented after it was done. A builder is looking at it in the same chat.`, chatId: t.chatId })
  if (!['running', 'queued'].includes(t.status)) Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: 0 })
  changed()
  pump()
})

// A reviewer says the PR can be merged (a comment like "OK to merge", or Approve in Bitbucket): its task is finished,
// with no reply needed. Not while a builder is on it or changes are uncommitted (those are named instead). A later
// comment that asks for something opens it again (review_comments, above).
agent.hooks.on('pr_approved', ({ pr, by = [], how }) => {
  const t = st.tasks.find(x => x.pr === pr && LIVE.includes(x.status) && x.status !== 'offered')
  if (!t) return
  const who = by.join(', ') || 'A reviewer'
  const said = how === 'approve' ? `${who} approved PR #${pr}` : `${who} said PR #${pr} is OK to merge`
  t.okToMerge = { by: who, how, at: Date.now() }
  const r = t.result || {}
  if (t.status === 'done') log(t, said)
  else if (['running', 'queued'].includes(t.status) || busyChat(t) || t.acting || t.newComments?.length) log(t, `${said}; the builder is still on it, so the task stays open`)
  else if (r.files?.length && !r.committed) {
    log(t, `${said}, but ${r.files.length} changed file(s) are not committed, so the task stays open`)
    notify({ title: `PR #${pr}: OK to merge, changes not committed`.slice(0, 60), body: `${said}. ${t.title} still has ${r.files.length} uncommitted file(s): commit them, or complete the task.`, chatId: t.chatId })
  } else {
    const unposted = (r.replies || []).filter(x => !x.postedAt).length
    Object.assign(t, { status: 'done', doneAt: Date.now(), completedBy: 'approval' })
    log(t, `${said}: completed${unposted ? `, leaving ${unposted} reply draft(s) unposted (not needed now)` : ''}. A new comment that asks for something opens it again.`)
    if (t.chatId && agent.getChat(t.chatId)) agent.noteForNextTurn(t.chatId, `${said}, so Agent Hub marked this task complete. New review comments will open it again.`)
    notify({ title: `PR #${pr}: ${how === 'approve' ? 'approved' : 'OK to merge'}`, body: `${said}. The task is complete; no reply needed.`, chatId: t.chatId })
    agent.hooks.emit('task_event', { text: `${said}; its task chat was completed, with no reply needed.`, low: true })
  }
  changed()
  pump()
})

// The PR the user's open PR list knows for a ticket (data/prwatch.json), if exactly one
function openPrFor (key, prs = load('prwatch.json', {}).prs || {}) {
  const re = new RegExp(`\\b${key}\\b`, 'i')
  const hits = Object.entries(prs).filter(([, p]) => re.test(`${p.title} ${p.branch || ''}`))
  return hits.length === 1 ? { id: Number(hits[0][0]), url: hits[0][1].url } : null
}

function ticketTask (tk, { auto = false, mode = 'build', status = 'queued' } = {}) {
  return newTask({
    kind: 'ticket', ticket: tk.key, ticketTitle: tk.summary, ticketInfo: { summary: tk.summary, type: tk.type, priority: tk.priority, labels: tk.labels, status: tk.status },
    title: `${tk.key} ${tk.summary}`.slice(0, 80), mode, auto, status
  })
}

// Every few minutes: the user's open Jira tickets. One that was not assigned to them at the last check is offered
// (or started, when it is labelled ai-ready). The first check only learns what is there.
async function pollJira () {
  if (!cfg.enabled || !jira.hasToken() || !config.jira.accountId) return
  try {
    const issues = await jira.search(`assignee = "${config.jira.accountId}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`, ['summary', 'status', 'priority', 'labels', 'issuetype', 'updated'], 50)
    st.tickets = issues.map(i => ({
      key: i.key, summary: i.fields.summary, status: i.fields.status?.name, statusCategory: i.fields.status?.statusCategory?.key,
      priority: i.fields.priority?.name, labels: i.fields.labels || [], type: i.fields.issuetype?.name, updated: i.fields.updated, url: `${config.jira.site}/browse/${i.key}`
    }))
    st.ticketsAt = Date.now()
    st.ticketsError = ''
    const first = !Array.isArray(st.seenTickets)
    const seen = new Set(st.seenTickets || [])
    for (const tk of st.tickets) {
      if (first || seen.has(tk.key)) continue
      if (st.tasks.some(t => t.ticket === tk.key && LIVE.includes(t.status))) continue
      if (openPrFor(tk.key)) continue // already in review: its comments come in through the PR
      const auto = cfg.aiReady && tk.labels.some(l => /^ai[-_ ]?ready$/i.test(l))
      const t = ticketTask(tk, { auto, status: auto ? 'queued' : 'offered' })
      log(t, auto ? 'Assigned to you with the ai-ready label: started by itself' : 'Assigned to you: waiting for Start')
      notify({ title: `${tk.key} ${auto ? 'started (ai-ready)' : 'assigned to you'}`, body: `${tk.summary} · ${tk.priority || ''}${auto ? '. A builder is on it.' : '. Start, investigate first, or not now.'}`, url: auto ? undefined : '/#/tasks', chatId: undefined })
      // the Brain fits it into the day's plan (a triage note, a place in the order) or says it can wait
      agent.hooks.emit('task_event', { text: `New ticket assigned to the user: ${tk.key} "${tk.summary}" · ${tk.type || 'issue'} · priority ${tk.priority || '-'}${tk.labels.length ? ` · labels ${tk.labels.join(', ')}` : ''} · ${tk.status}. ${auto ? 'It is labelled ai-ready, so a task chat started on it by itself.' : 'It waits for the user\'s Start. If it belongs in today\'s plan, propose it (with a triage note) or say where it fits; if not, say it can wait.'}` })
    }
    st.seenTickets = st.tickets.map(k => k.key) // a ticket that leaves and comes back counts as new again
  } catch (e) {
    st.ticketsError = e.message
  }
  changed()
  pump()
}

// ---------- the user's actions (buttons, or typed in the task's chat) ----------

const ready = t => {
  if (!t.chatId || !agent.getChat(t.chatId) || !t.worktree || !fs.existsSync(t.worktree)) throw http(409, 'This task\'s chat or worktree is gone')
  if (busyChat(t)) throw http(409, 'The builder is still working in this chat. Wait for it to finish, or stop it first.')
  if (t.acting) throw http(409, `Already busy: ${t.acting}`)
}
const audit = (t, what, input) => append('audit.jsonl', { ts: Date.now(), chatId: t.chatId, tool: `${what} (you)`, input: String(input).slice(0, 2000), decision: 'user-send' })
const allReplied = t => !(t.result?.replies || []).some(x => !x.postedAt)
function maybeDone (t) {
  const r = t.result
  const committed = !r?.files?.length || r.committed
  const replied = t.kind !== 'pr-comments' || allReplied(t)
  const pr = t.kind !== 'ticket' || t.pr || t.mode === 'investigate'
  if (committed && replied && pr && ['ready', 'question', 'blocked'].includes(t.status)) { t.status = 'done'; t.doneAt = Date.now() }
}

export async function commitPush (id, { message, force = false } = {}) {
  const t = must(id)
  ready(t)
  const g = gate(t)
  if (!g.ok && !(force && g.force)) throw http(409, g.why)
  const r = t.result
  const cm = commitMessage(message || r.commitMessage)
  const msg = cm.message
  if (!msg) throw http(400, 'There is no commit message')
  if (!cm.ok) throw http(400, `This commit message would be rejected: "${msg.slice(0, 120)}". ${COMMIT_HELP}`)
  t.acting = 'committing and pushing'
  changed()
  try {
    const local = await git.currentBranch(t.worktree)
    const out = await git.commitAndPush(repo, { path: t.worktree, branch: local, remoteBranch: t.branch, files: r.files, message: msg, committed: t.pendingCommit })
    t.pendingCommit = undefined
    r.committed = out.sha
    r.commitMessage = msg
    ;(t.commits ||= []).push({ sha: out.sha, message: msg, branch: t.branch, at: Date.now() })
    t.onRemote = true
    const line = `Committed ${out.sha} and pushed to ${t.branch}${out.created ? ' (new branch)' : ''}${out.merged ? `, after merging ${out.merged} new commit(s) from ${repo.remote}/${t.branch}` : ''}${!g.ok ? `. Committed without: ${g.why}` : ''}`
    log(t, line)
    audit(t, 'Commit & push', `${t.branch}: ${msg} · ${r.files.join(', ')}`)
    agent.noteForNextTurn(t.chatId, `the user had Agent Hub commit your changes as ${out.sha} ("${msg}") and push them to ${t.branch}.`)
    maybeDone(t)
    return line
  } catch (e) {
    if (e.committed) t.pendingCommit = e.committed
    log(t, `Commit & push failed: ${e.message}`)
    throw http(502, e.message)
  } finally {
    t.acting = ''
    changed()
  }
}

// replies: the user's edited texts, by reply id
export async function postReplies (id, { replies } = {}) {
  const t = must(id)
  ready(t)
  if (!t.pr) throw http(409, 'This task has no PR to reply on')
  const list = t.result?.replies || []
  for (const e of replies || []) {
    const x = list.find(y => y.id === e.id)
    if (x && !x.postedAt && typeof e.text === 'string') x.text = e.text
  }
  const todo = list.filter(x => !x.postedAt && x.text.trim())
  if (!todo.length) throw http(409, 'No reply is waiting')
  const sha = t.result.committed
  if (!sha && todo.some(x => x.text.includes('{commit}'))) throw http(409, 'A reply mentions the commit, and nothing is committed yet. Commit & push first, or edit the reply.')
  t.acting = 'posting the replies'
  changed()
  const done = []
  try {
    const bb = await bitbucket.connect(repo)
    for (const x of todo) {
      const body = x.text.replaceAll('{commit}', sha || '')
      const res = await bb.addComment(t.pr, body, x.commentId)
      Object.assign(x, { postedAt: Date.now(), url: res?.links?.html?.href || '', sent: body })
      done.push(x)
      audit(t, 'Post reply', `#${t.pr}${x.commentId ? ` → comment ${x.commentId}` : ''}: ${body}`)
    }
  } catch (e) {
    log(t, `Posted ${done.length} of ${todo.length} replies, then: ${e.message}`)
    throw http(502, `Posted ${done.length} of ${todo.length}: ${e.message}`)
  } finally {
    if (done.length) agent.noteForNextTurn(t.chatId, `the user posted ${done.length} of your reply drafts on PR #${t.pr}.`)
    t.acting = ''
    changed()
  }
  const line = `Posted ${done.length} repl${done.length === 1 ? 'y' : 'ies'} on PR #${t.pr}`
  log(t, line)
  maybeDone(t)
  changed()
  return line
}

export async function openPr (id, { title, description } = {}) {
  const t = must(id)
  ready(t)
  if (t.kind !== 'ticket') throw http(409, 'Only a ticket task opens a PR')
  if (t.pr) throw http(409, `PR #${t.pr} is already open`)
  if (!t.commits?.length) throw http(409, 'Commit & push first')
  const r = t.result || {}
  const prTitle = String(title || r.prTitle || t.commits.at(-1).message).trim()
  const body = String(description || r.prDescription || `${config.jira.site}/browse/${t.ticket}`).trim()
  t.acting = 'opening the PR'
  changed()
  try {
    const bb = await bitbucket.connect(repo)
    const pr = await bb.createPullRequest({ title: prTitle, description: body, source: t.branch, destination: repo.baseBranch, reviewers: cfg.prReviewers })
    Object.assign(t, { pr: pr.id, prUrl: pr.links?.html?.href || '', prTitle: pr.title })
    const line = `Opened PR #${pr.id} into ${repo.baseBranch}: ${t.prUrl}`
    log(t, line)
    audit(t, 'Open PR', `${prTitle} · ${t.branch} → ${repo.baseBranch}`)
    agent.noteForNextTurn(t.chatId, `the user opened PR #${pr.id} (${t.prUrl}). Review comments on it will come into this chat.`)
    maybeDone(t)
    return line
  } catch (e) {
    log(t, `Opening the PR failed: ${e.message}`)
    throw http(502, e.message)
  } finally {
    t.acting = ''
    changed()
  }
}

// Ship: everything still waiting, in order, in one tap: commit and push, post the replies, open the PR (a ticket).
// Stops at the first step that fails, with what was done before it.
export async function ship (id, { force = false } = {}) {
  const t = must(id)
  ready(t)
  const r = t.result || {}
  const steps = []
  if (r.files?.length && !r.committed) steps.push(() => commitPush(id, { force }))
  if ((r.replies || []).some(x => !x.postedAt)) steps.push(() => postReplies(id))
  if (t.kind === 'ticket' && !t.pr && t.mode !== 'investigate' && (t.commits?.length || (r.files?.length && !r.committed))) steps.push(() => openPr(id))
  if (!steps.length) throw http(409, 'Nothing is waiting to ship')
  const done = []
  for (const step of steps) {
    try { done.push(await step()) } catch (e) { throw http(e.status || 502, done.length ? `${done.join('. ')}. Then: ${e.message}` : e.message) }
  }
  return done.join('. ')
}

// Tell the team: the new PR's title and link to the team's Google Chat (the webhook the branch-pr-creator agent uses)
export async function tellTeam (id, { text } = {}) {
  const t = must(id)
  if (!t.pr || !t.prUrl) throw http(409, 'Open the PR first')
  if (t.toldTeamAt) throw http(409, 'The team was already told')
  let hook = ''
  try { hook = fs.readFileSync(cfg.teamWebhookFile, 'utf8').trim() } catch {}
  if (!/^https:\/\/chat\.googleapis\.com\//.test(hook)) throw http(409, `No Google Chat webhook in ${cfg.teamWebhookFile}`)
  const body = String(text || cfg.teamMessage.replace('{title}', t.prTitle || t.title).replace('{url}', t.prUrl))
  const res = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ text: body }) }).catch(e => ({ ok: false, statusText: e.message }))
  if (!res.ok) throw http(502, `Google Chat did not take it: ${res.status || ''} ${res.statusText || ''}`.trim())
  t.toldTeamAt = Date.now()
  log(t, 'Told the team in Google Chat')
  audit(t, 'Tell the team', body)
  changed()
  return 'Posted to the team\'s Google Chat'
}

// After the PR is merged or declined: the task is done, and its worktree can go (only when nothing would be lost)
agent.hooks.on('pr_closed', ({ pr, state, by }) => {
  for (const t of st.tasks.filter(x => x.pr === pr && x.status !== 'closed')) {
    Object.assign(t, { prState: state, status: t.status === 'running' ? t.status : 'done', doneAt: Date.now() })
    log(t, `PR #${pr} ${state.toLowerCase()}${by ? ` by ${by}` : ''}`)
    // the Jira move after a merge waits on the card for the user's tap
    const key = ticketOf(t)
    if (state === 'MERGED' && key && jira.hasToken()) notify({ title: `PR #${pr} merged`, body: `${t.title}. Move ${key} in Jira from the task card.`, chatId: t.chatId })
  }
  changed()
})

// ---------- ready to merge, and the ticket's Jira status ----------

// What the watchers know about the task's PR (approvals, change requests, the pipeline), read from the files they
// write every few minutes, at most once every 5 seconds however many cards ask.
let watchMemo = { at: 0 }
const watched = () => {
  if (Date.now() - watchMemo.at > 5e3) watchMemo = { at: Date.now(), pr: load('prwatch.json', {}).prs || {}, pipe: load('pipewatch.json', {}).prs || {} }
  return watchMemo
}
// Ready to merge: approved (cfg.approvalsToMerge, 1 by default), no change request, the pipeline passed, and nothing of
// the task's still waiting (uncommitted files, unposted replies, a builder at work). The user merges it in Bitbucket.
export function mergeState (t) {
  if (!t.pr || t.prState) return null
  const w = watched()
  const reviews = Object.values(w.pr[t.pr]?.reviews || {})
  const approvals = reviews.filter(r => r.state === 'approved').map(r => r.name)
  const changes = reviews.filter(r => r.state === 'changes_requested').map(r => r.name)
  const pipe = w.pipe[t.pr]
  const pipeline = pipe?.state || 'NONE'
  const need = cfg.approvalsToMerge || 1
  const r = t.result || {}
  const missing = [
    approvals.length < need && (approvals.length ? `${approvals.length} of ${need} approvals` : 'no approval yet'),
    changes.length && `changes requested by ${changes.join(', ')}`,
    pipeline !== 'SUCCESSFUL' && (pipeline === 'NONE' ? 'no pipeline yet' : `pipeline ${pipeline.toLowerCase()}`),
    r.files?.length && !r.committed && 'changes not committed',
    (r.replies || []).some(x => !x.postedAt) && 'replies not posted',
    (busyChat(t) || ['running', 'queued'].includes(t.status)) && 'the builder is working'
  ].filter(Boolean)
  return { ready: !missing.length, approvals, missing, pipeline, pipelineUrl: pipe?.pipelineUrl || '' }
}

// Tell the user once when a PR becomes ready to merge (again after it stopped being ready, say a new commit)
function watchReady () {
  for (const t of st.tasks.filter(x => x.pr && !x.prState && LIVE.includes(x.status))) {
    const m = mergeState(t)
    if (m?.ready && !t.readyAt) {
      t.readyAt = Date.now()
      log(t, `Ready to merge: approved by ${m.approvals.join(', ')}, pipeline passed`)
      notify({ title: `PR #${t.pr} is ready to merge`, body: `${t.title}: approved by ${m.approvals.join(', ')}, pipeline passed. Merge it in Bitbucket.`, chatId: t.chatId })
      agent.hooks.emit('task_event', { text: `Task ${t.title}: PR #${t.pr} is ready to merge (approved by ${m.approvals.join(', ')}, pipeline passed). The user merges it.`, low: true })
      changed()
    } else if (m && !m.ready && t.readyAt) {
      t.readyAt = undefined
      changed()
    }
  }
}

const TICKET_RE = /\b(FM-\d+)\b/i
export const ticketOf = t => (t.ticket || `${t.branch || ''} ${t.prTitle || ''} ${t.title || ''}`.match(TICKET_RE)?.[1] || '').toUpperCase()

// The Jira move a task suggests, by the status it leads to (config tasks.jiraMoves replaces these): after the merge
// into develop, when the PR is up, and when a builder starts on a ticket. Offered only when the ticket's workflow
// allows that move from where it is now; every other allowed move is in the card's menu.
const JIRA_MOVES = [
  { when: 'merged', to: 'Develop Testing', why: 'the PR was merged into develop' },
  { when: 'pr', from: ['To Do', 'Dev Ready', 'Discovery', 'In Progress', 'Re-opened'], to: 'Preview Testing', why: 'the PR is up for review' },
  { when: 'working', from: ['To Do', 'Dev Ready', 'Discovery', 'Re-opened'], to: 'In Progress', why: 'a builder is working on it' }
]
export function suggestMove (t, status, moves) {
  const stage = t.prState === 'MERGED' ? 'merged' : t.pr && !t.prState ? 'pr' : t.kind === 'ticket' && t.mode !== 'investigate' && t.status !== 'offered' ? 'working' : ''
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
  const rule = (cfg.jiraMoves || JIRA_MOVES).find(r => r.when === stage && (!r.from || r.from.some(f => same(f, status))))
  if (!rule || same(rule.to, status)) return null
  const m = moves.find(x => same(x.to, rule.to))
  return m ? { ...m, why: rule.why } : null
}

async function jiraNow (t) {
  const key = ticketOf(t)
  if (!key) throw http(404, 'This task has no Jira ticket')
  if (!jira.hasToken()) throw http(409, 'No Jira token in .env: Agent Hub reads and moves tickets with your own token')
  const [issue, moves] = await Promise.all([jira.getIssue(key, ['status']), jira.transitions(key)]).catch(e => { throw http(502, e.message) })
  return { key, status: issue.fields?.status?.name || '', moves }
}

// The ticket's status now, the moves its workflow allows, and the one this task suggests (read-only)
export async function jiraStatus (id) {
  const t = must(id)
  const { key, status, moves } = await jiraNow(t)
  return { key, url: `${config.jira.site}/browse/${key}`, status, moves, suggested: suggestMove(t, status, moves), moved: t.jiraMoves || [] }
}

// Move the ticket: only from the user's tap. Checked against the workflow again right before, as the ticket may
// have moved since the card loaded.
export async function jiraMove (id, transitionId) {
  const t = must(id)
  const { key, status: from, moves } = await jiraNow(t)
  const m = moves.find(x => String(x.id) === String(transitionId))
  if (!m) throw http(409, `${key} is in ${from} now and can't make that move. Reload the card.`)
  try { await jira.transition(key, m.id) } catch (e) { log(t, `Jira move failed: ${e.message}`); throw http(502, e.message) }
  ;(t.jiraMoves ||= []).push({ from, to: m.to, at: Date.now() })
  const line = `Moved ${key} from ${from} to ${m.to} in Jira`
  log(t, line)
  audit(t, 'Move Jira ticket', `${key}: ${from} → ${m.to} (${m.name})`)
  if (t.chatId && agent.getChat(t.chatId)) agent.noteForNextTurn(t.chatId, `the user moved ${key} in Jira from ${from} to ${m.to}.`)
  agent.hooks.emit('task_event', { text: `The user moved ${key} in Jira from ${from} to ${m.to}.`, low: true })
  changed()
  return line
}
export async function removeWorktree (id) {
  const t = must(id)
  if (t.kind === 'ask') throw http(409, 'A question is answered in the shared read-only checkout of develop, which stays')
  if (busyChat(t)) throw http(409, 'The builder is still working')
  if (!t.worktree || !fs.existsSync(t.worktree)) throw http(409, 'The worktree is already gone')
  const left = await git.leftovers(t.worktree, repo)
  if (left.uncommitted) throw http(409, `${left.uncommitted} uncommitted file(s) in the worktree: they would be lost`)
  if (left.unpushed?.length && !t.prState) throw http(409, `${left.unpushed.length} commit(s) not pushed: they would be lost`)
  await git.removeWorktree(repo, t.worktree)
  agent.markWorktreeRemoved(t.chatId)
  Object.assign(t, { worktreeRemoved: Date.now(), status: t.status === 'closed' ? 'closed' : 'done' })
  log(t, 'Worktree removed; the chat stays readable')
  changed()
  return 'Worktree removed'
}

// The Brain's approved plan: each planned ticket or PR becomes a task here, in the plan's order, with the Brain's
// triage note as the builder's brief. Returns the task (an existing live one for the same work is reused).
export function fromPlan ({ ticket, pr, branch, title, mode = 'build', brief = '', order = 99, planId }) {
  const key = ticket ? String(ticket).toUpperCase() : ''
  const live = st.tasks.find(t => LIVE.includes(t.status) && ((key && t.ticket === key) || (pr && t.pr === pr)))
  if (live) {
    Object.assign(live, { planOrder: order, brief: brief || live.brief, planId })
    if (live.status === 'offered') Object.assign(live, { status: 'queued', queuedAt: Date.now(), mode })
    log(live, `In today's plan, #${order}`)
    changed()
    pump()
    return live
  }
  const tk = st.tickets.find(k => k.key === key) || { key, summary: title || key }
  const t = key
    ? ticketTask(tk, { mode })
    : newTask({ kind: 'pr-work', pr, branch, onRemote: true, title: (title || `PR #${pr}`).slice(0, 80), status: 'queued', mode })
  Object.assign(t, { planOrder: order, brief, planId, fromPlan: true })
  log(t, `From today's plan, #${order}`)
  changed()
  pump()
  return t
}

// offered ticket → Start or Investigate; investigated ticket → Start fixing; failed or stopped → try again
export function start (id, { mode } = {}) {
  const t = must(id)
  if (t.status === 'offered') {
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), mode: mode || 'build' })
    log(t, mode === 'investigate' ? 'You asked to investigate first' : 'You tapped Start')
  } else if (t.kind === 'ticket' && t.mode === 'investigate' && mode !== 'investigate' && t.chatId) {
    if (busyChat(t)) throw http(409, 'The builder is still working')
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), mode: 'build', followUp: 'The user tapped Start fixing. Fix it now as you proposed: build it, run the code-review skill and the qa agent as in your instructions, then call report_result. Do not commit.' })
    log(t, 'You tapped Start fixing')
  } else if (['failed', 'question', 'blocked'].includes(t.status)) {
    if (busyChat(t)) throw http(409, 'The builder is still working')
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: 0, followUp: t.chatId && agent.getChat(t.chatId)?.started ? `Try again: carry on with the task from where it stopped, then call ${t.kind === 'ask' ? 'answer' : 'report_result'}.` : '' })
    log(t, 'You asked to try again')
  } else throw http(409, `This task is ${t.status}`)
  changed()
  pump()
  return view(t)
}

// a ticket from the list of the user's open tickets, started by hand
export function startTicket (key, { mode = 'build' } = {}) {
  const tk = st.tickets.find(k => k.key === key)
  if (!tk) throw http(404, `${key} is not in your open tickets`)
  const open = st.tasks.find(t => t.ticket === key && LIVE.includes(t.status))
  if (open) return open.status === 'offered' ? start(open.id, { mode }) : view(open)
  const pr = openPrFor(key)
  if (pr) throw http(409, `${key} already has your open PR #${pr.id}: its review comments start work by themselves`)
  const t = ticketTask(tk, { mode })
  log(t, mode === 'investigate' ? 'You asked to investigate it' : 'You tapped Start')
  changed()
  pump()
  return view(t)
}

export function dismiss (id) {
  const t = must(id)
  if (t.status === 'running' || busyChat(t)) throw http(409, 'Stop the builder first')
  const was = t.status
  Object.assign(t, { status: 'closed', closedAt: Date.now() })
  log(t, was === 'offered' ? 'Not now' : 'You closed it')
  changed()
  pump()
  return view(t)
}

// Complete: the user says this task is finished as it stands (say a reply was answered on Bitbucket by hand, or a
// question needs nothing more). Nothing is committed or posted; what is still waiting is left as it is and named.
// New review comments on its PR still come back into the same chat, as for any done task.
export const COMPLETABLE = ['ready', 'question', 'blocked', 'failed']
export function complete (id) {
  const t = must(id)
  if (t.status === 'running' || busyChat(t)) throw http(409, 'The builder is still working. Wait for it to finish, or stop it first.')
  if (t.acting) throw http(409, `Already busy: ${t.acting}`)
  if (!COMPLETABLE.includes(t.status)) throw http(409, `This task is ${t.status}`)
  const r = t.result || {}
  const left = [
    r.files?.length && !r.committed && `${r.files.length} file${r.files.length === 1 ? '' : 's'} not committed`,
    (r.replies || []).some(x => !x.postedAt) && `${r.replies.filter(x => !x.postedAt).length} reply draft(s) not posted`,
    t.kind === 'ticket' && t.mode !== 'investigate' && !t.pr && t.commits?.length && 'no PR opened',
    t.kind === 'ask' && t.ask?.space && r.reply && !t.ask.replySentAt && 'the reply not sent'
  ].filter(Boolean)
  Object.assign(t, { status: 'done', doneAt: Date.now(), completedByUser: true })
  const line = `You marked it complete${left.length ? ` (left as it was: ${left.join(', ')})` : ''}`
  log(t, line)
  if (t.chatId && agent.getChat(t.chatId)) agent.noteForNextTurn(t.chatId, `the user marked this task complete${left.length ? `, leaving ${left.join(', ')}` : ''}. Treat it as finished unless new review comments or the user bring it back.`)
  changed()
  pump()
  return line
}

// Bring changes to my checkout: the task's branch and uncommitted changes into the user's own checkout, where their dev
// servers run, done here in code in a few seconds (a builder took a minute or more and cost tokens for four git
// commands). Their uncommitted work is refused unless stash is asked for (tolocal.js).
export async function bringToLocal (id, { stash = false } = {}) {
  const t = must(id)
  if (t.kind === 'ask') throw http(409, 'A question has no changes to bring')
  if (!t.worktree || !fs.existsSync(t.worktree)) throw http(409, 'This task\'s worktree is gone')
  if (busyChat(t) || t.status === 'running') throw http(409, 'The builder is still working. Wait for it to finish, or stop it first.')
  if (t.acting) throw http(409, `Already busy: ${t.acting}`)
  t.acting = 'bringing the changes to your checkout'
  changed()
  try {
    const r = await toLocal({ worktree: t.worktree, branch: t.branch, files: t.result?.files?.length ? t.result.files : null, main: repo.path, remote: repo.remote, stash })
    log(t, `Brought to your checkout: ${r.branch} at ${r.commit}${r.files.length ? `, plus ${r.files.length} uncommitted file(s)` : ''}${r.stashed ? ' (your changes stashed)' : ''}`)
    return describeLocal(r, repo.path)
  } finally {
    t.acting = ''
    changed()
  }
}

// Typed in a task's chat: "commit and push", "post the reply", "open the PR" (and "commit and push anyway" to commit
// without the review or QA that is missing). Anything else goes to the builder as usual. Returns true when handled.
const COMMANDS = [
  { act: ['commit', 'reply'], re: /^(please\s+)?commit\s*(,|and|&|\+)?\s*push((\s*(,|and|&|\+|then))+)\s*(post|send)\s+(the\s+)?(reply|replies|comments?)(\s+anyway)?[\s.!]*$/i },
  { act: ['commit'], re: /^(please\s+)?(go\s+ahead\s+(and\s+)?)?(commit(\s*(,|and|&|\+)?\s*push)?|push)(\s+(it|them|this|the\s+changes|now|anyway))*(\s+please)?[\s.!]*$/i },
  { act: ['reply'], re: /^(please\s+)?(post|send)\s+(the\s+|my\s+)?(reply|replies|comments?)(\s+now)?(\s+please)?[\s.!]*$/i },
  { act: ['pr'], re: /^(please\s+)?(open|create|raise)\s+(the\s+|a\s+)?(pr|pull\s+request)(\s+now)?(\s+please)?[\s.!]*$/i },
  { act: ['ship'], re: /^(please\s+)?ship(\s+it)?(\s+now)?(\s+anyway)?(\s+please)?[\s.!]*$/i },
  { act: ['team'], re: /^(please\s+)?(tell|notify|ping)\s+the\s+team(\s+now)?(\s+please)?[\s.!]*$/i },
  { act: ['complete'], re: /^(please\s+)?(mark\s+(it|this|the\s+task|the\s+chat)\s+(as\s+)?(done|complete[d]?|finished)|complete\s+(it|this|the\s+task|the\s+chat))(\s+please)?[\s.!]*$/i },
  // "bring changes to local tree", "apply the changes to my checkout", "... and stash mine"
  { act: ['local'], re: /^(please\s+)?(bring|apply|copy|move|put|pull|take)\s+(the\s+|these\s+|your\s+|all\s+|my\s+)?(changes?|code|work)\s+(in)?to\s+(my\s+|the\s+)?(local|checkout|main\s+checkout)(\s+(tree|tre|checkout|branch|repo|folder|copy|worktree))?(\s*(,|and)?\s*stash(\s+(mine|my\s+changes|it|them))?(\s+first)?)?(\s+please)?[\s.!]*$/i }
]
export const parseCommand = said => COMMANDS.find(x => x.re.test(String(said).trim()))?.act || null
export async function command (chatId, said) {
  const t = taskOfChat(chatId)
  if (!t) return false
  const c = COMMANDS.find(x => x.re.test(said.trim()))
  if (!c) return false
  agent.postItem(chatId, said, 'user')
  const out = []
  try {
    for (const act of c.act) {
      if (act === 'commit') out.push(await commitPush(t.id, { force: /\banyway\b/i.test(said) }))
      if (act === 'reply') out.push(await postReplies(t.id))
      if (act === 'pr') out.push(await openPr(t.id))
      if (act === 'ship') out.push(await ship(t.id, { force: /anyway/i.test(said) }))
      if (act === 'team') out.push(await tellTeam(t.id))
      if (act === 'complete') out.push(complete(t.id))
      if (act === 'local') out.push(await bringToLocal(t.id, { stash: /\bstash\b/i.test(said) }))
    }
    agent.postItem(chatId, `**Agent Hub** · ${out.join('. ').replace(/\.\s*$/, '')}.`)
  } catch (e) {
    const hint = /uncommitted changes, so nothing was changed/.test(e.message) ? ' Type "bring changes to local and stash mine" to put yours aside first.'
      : e.status === 409 && gate(t).force ? ' Type "commit and push anyway" to commit without it.' : ''
    agent.postItem(chatId, `**Agent Hub** · ${out.length ? `${out.join('. ')}. Then: ` : ''}${e.message}.${hint}`, 'error')
  }
  return true
}

// A task that runs long or goes round in circles: tell the user, and the Brain, which may step in. Once per sign.
function watchLong () {
  for (const t of st.tasks.filter(x => x.status === 'running')) {
    const signs = [
      t.phase === 'QA' && Date.now() - t.phaseAt > 20 * 60e3 && ['qa20', `QA has run for ${Math.round((Date.now() - t.phaseAt) / 60e3)} minutes`],
      (t.reviewRounds || 0) >= 3 && ['review3', `code-review has run ${t.reviewRounds} times`],
      Date.now() - (t.startedAt || Date.now()) > 60 * 60e3 && !t.reported && ['hour', `it has worked for ${Math.round((Date.now() - t.startedAt) / 60e3)} minutes without a report`]
    ].filter(Boolean)
    for (const [key, text] of signs) {
      if ((t.longSigns ||= []).includes(`${key}:${t.round}`)) continue
      t.longSigns.push(`${key}:${t.round}`)
      log(t, `Taking long: ${text}`)
      agent.hooks.emit('task_event', { text: `Task ${t.title} may be stuck: ${text} (phase: ${phaseLabel(t) || 'working'}). Look at its chat if you can tell whether to keep going, stop it or change approach, and tell the user.` })
      notify({ title: `${t.title}: taking long`.slice(0, 60), body: `${text}. Open the chat to see where it is.`, chatId: t.chatId })
      changed()
    }
  }
}

// ---------- a new session for a long task chat that went quiet ----------
//
// Every step of a session re-reads its whole conversation. After a task's first round that is 200-300k tokens, and
// after an hour the cached copy has expired too, so a later round (new review comments, "check now") paid $2-15 for a
// few steps. Instead, when the chat has been quiet over freshAfterMinutes and its conversation passed freshAboveTokens,
// the next turn starts a new session in the same worktree with a summary Agent Hub writes from the task's record (no
// model call). Inside the hour, or below the size, the session carries on, so a follow-up question keeps everything.

export async function freshIfStale (chatId) {
  const t = taskOfChat(chatId)
  const chat = agent.getChat(chatId)
  if (!t || t.kind === 'ask' || !chat?.started || !cfg.freshAfterMinutes || ['running', 'waiting'].includes(chat.status)) return false
  const { tokens, at } = agent.contextOf(chatId)
  const quiet = Date.now() - at
  if (!at || quiet < cfg.freshAfterMinutes * 60e3 || tokens < cfg.freshAboveTokens) return false
  const said = (await agent.history(chatId).catch(() => [])).filter(i => i.kind === 'user' && !i.sub).slice(-3).map(i => clip(i.text, 400))
  if (!await agent.freshSession(chatId)) return false
  agent.introForNextTurn(chatId, freshSummary(t, { tokens, quiet, said }))
  log(t, `New session: the old one had reached ${Math.round(tokens / 1000)}k tokens and was quiet for ${duration(quiet)}, so it goes on from Agent Hub's summary`)
  changed()
  return true
}

const duration = ms => ms < 2 * 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 2 * 864e5 ? `${Math.round(ms / 3600e3)} h` : `${Math.round(ms / 864e5)} days`

// What the new session starts from: the task, its last report, what was committed and posted, and the last messages
export function freshSummary (t, { tokens = 0, quiet = 0, said = [] } = {}) {
  const r = t.result || {}
  const key = ticketOf(t)
  const replies = r.replies || []
  return [
    `This task goes on in a new session. The earlier one had grown to about ${Math.round(tokens / 1000)}k tokens and was quiet for ${duration(quiet)}, so instead of the whole conversation you get this summary of Agent Hub's record. The worktree is the same: your changes and commits are all there (git status, git log, git diff). Read again only what the next step needs. Your instructions and the rules are unchanged.\n`,
    `Task: ${t.title}`,
    t.pr ? `PR #${t.pr}${t.prUrl ? ` (${t.prUrl})` : ''}, source branch ${t.branch}` : t.branch ? `Branch: ${t.branch}` : '',
    key ? `Ticket ${key} (${config.jira.site}/browse/${key}): read it with jira_issue if you need it` : '',
    t.mode === 'investigate' ? 'Mode: investigate only, no code change' : '',
    t.brief ? `Brief:\n${clip(t.brief, 1500)}` : '',
    r.status ? `Your last report (${r.status}${r.at ? `, ${new Date(r.at).toLocaleString('en-GB')}` : ''}): ${r.summary || ''}` : 'No report yet.',
    ...(r.points || []).map(p => `- [${p.verdict}] ${p.point}: ${clip(p.note, 300)}`),
    r.review ? `code-review: ${clip(r.review.summary, 300)}` : '',
    r.qa ? `QA ${r.qa.status}: ${clip(r.qa.summary, 300)}` : '',
    r.files?.length ? `Files in that report: ${r.files.join(', ')} (${r.committed ? `committed as ${r.committed}` : 'not committed yet'})` : '',
    t.commits?.length ? `Pushed by Agent Hub: ${t.commits.map(c => `${c.sha} "${clip(c.message, 120)}"`).join('; ')}` : '',
    replies.length ? `Reply drafts: ${replies.filter(x => x.postedAt).length} of ${replies.length} posted` : '',
    t.status === 'question' && r.question ? `Your open question to the user: ${clip(r.question, 500)}` : '',
    t.log?.length ? `Recent events: ${t.log.slice(-6).map(l => l.text).join(' · ')}` : '',
    said.length ? `The last messages in this chat, oldest first:\n${said.map(s => `> ${s}`).join('\n')}` : ''
  ].filter(x => x !== '').join('\n')
}

// ---------- asks: a question from Google Chat, answered before any builder ----------
//
// Someone asks the user in Google Chat to check something. The Brain hands it here (answer_question), or the user
// types a question on the Tasks page. A small agent answers it: Sonnet, read-only, in a shared checkout of develop,
// with the databases and Jira to read and a step cap. It hands in the answer, a reply in the user's voice (sent only
// when the user taps Send), and whether a builder is needed. Start builder makes a ticket task whose brief is what it
// found, so the builder doesn't start over.

const ASK_READ = ['Read', 'Grep', 'Glob', ...['log', 'show', 'blame'].map(c => `Bash(git ${c}:*)`), 'Bash(ls:*)', 'Bash(pwd)']
const ASK_NOTE = () => `You answer one question someone asked the user, a developer on the web-app team, for Agent Hub. You work for the user, not for the person who asked: the user reads your answer on their phone and decides whether your reply is sent.

How:
- This folder is a read-only checkout of develop. Read the code here: Grep inside the folder you need, not the whole repo. The repo's CLAUDE.md explains its layout.
- Data: read the databases with db_query (its description says which database is which), one SELECT at a time with a small LIMIT. Say which database each fact comes from.
- Jira: jira_issue and jira_search, read-only.
- The Google Chat thread: chat_thread, when the message refers to something said before it.
- You cannot change code, run the app or tests, write files or message anyone.
- Stay small: you have ${cfg.askMaxTurns} steps. Stop as soon as you can answer.
- Finish by calling answer, once. needsBuilder is true when the real answer needs a code change, needs the problem reproduced in the running app, or you are not confident. Then give builderWhy, builderMode and a brief for the builder: what you found and where (file:line, query results), and what is still unchecked, so it doesn't redo your work.
- The reply is in the user's voice: short, plain, specific and polite, with no mention of AI or an agent, and no file paths unless the person is a developer who would want them. Never promise a fix or a date; the user decides that. When a builder is needed, the reply can say the user is looking into it.
- Facts only. Say what you checked and what you did not.`

const ANSWER = {
  answer: z.string().describe('for the user: what you found, with evidence (file:line on develop, query results with the database, ticket links). A few short lines.'),
  confidence: z.enum(['high', 'medium', 'low']).describe('high: checked at the source; medium: likely, with one thing unchecked; low: a guess'),
  reply: z.string().optional().describe('the reply to the person who asked, in the user\'s voice; leave it out when there is nothing to tell them yet'),
  needsBuilder: z.boolean().describe('true when the answer needs a code change, needs the problem reproduced in the running app, or you are not confident'),
  builderWhy: z.string().optional().describe('why a builder is needed, in one line'),
  builderMode: z.enum(['build', 'investigate']).optional().describe('build: a code change is needed and you know where; investigate: the cause still has to be found'),
  ticket: z.string().optional().describe('the Jira ticket this is about, if there is one (FM-1234)'),
  brief: z.string().optional().describe('for the builder: what you found and where, what to change or check next')
}

// the answer agent's answer tool (exported for tests)
export async function onAnswer (chat, a) {
  const t = taskOfChat(chat.id)
  if (!t || t.kind !== 'ask') return failed('This chat has no question any more; nothing was recorded.')
  if (a.needsBuilder && !a.builderWhy?.trim()) return failed('Say in builderWhy why a builder is needed, then call answer again.')
  const ticket = String(a.ticket || '').toUpperCase().match(TICKET_RE)?.[1] || ''
  t.result = { ...a, ticket, at: Date.now() }
  t.reported = true
  t.reportedAt = Date.now()
  changed()
  return text('Answered. The user reads it and decides about the reply; you can stop now.')
}

agent.registerKind('ask', {
  note: ASK_NOTE, quiet: true, readOnly: true, noPosting: true, maxTurnMinutes: 20,
  postingWhy: 'Blocked: nothing leaves this machine from the answer agent. Put the reply in answer; the user sends it.',
  options: chat => ({
    // lean: only the tools it uses, no skill list, the repo's CLAUDE.md, no MCP server started with it (the databases
    // in askMcp through db_query, each started on its first query)
    tools: ['Read', 'Grep', 'Glob', 'Bash'], skills: [], settingSources: ['project'],
    mcpAllow: [],
    onlyAllowedTools: true,
    allowedTools: ['mcp__tasks', ...ASK_READ],
    maxTurns: cfg.askMaxTurns,
    mcpServers: {
      tasks: createSdkMcpServer({
        name: 'tasks',
        version: '1.0.0',
        tools: [
          tool('answer', 'Hand in your answer: what you found for the user, the reply for the person who asked, and whether a builder is needed.', ANSWER, a => onAnswer(chat, a)),
          dbQueryTool(tool, repo.path, cfg.askMcp),
          tool('chat_thread', 'Read the Google Chat thread the question was asked in (the last messages of a DM), oldest first. Read-only.', {}, async () => {
            const t = taskOfChat(chat.id)
            if (!t?.ask?.space) return failed('This question did not come from Google Chat')
            try {
              const g = await import('../mcp/gchat.js')
              return text(await g.threadText(t.ask.space, t.ask.dm ? '' : t.ask.thread) || 'No messages.')
            } catch (e) { return failed(e.message) }
          }),
          ...jiraTools()
        ].filter(Boolean)
      })
    }
  })
})

const clip = (s, n) => { const x = String(s || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x }

// A new question. From Google Chat: { text, from, space, message, thread, dm, spaceName, url, at }; the same message
// twice gives the task already made. From the user: just { text }.
export function ask ({ text: said, question = '', from = '', space = '', message = '', thread = '', dm = false, spaceName = '', url = '', at = '' } = {}) {
  const body = String(said || '').trim()
  if (!body) throw http(400, 'There is no question')
  if (message) {
    const same = st.tasks.find(t => t.kind === 'ask' && t.ask?.message === message)
    if (same) return view(same)
  }
  const who = from || (space ? 'Someone' : 'You')
  const t = newTask({ kind: 'ask', status: 'queued', title: `${who === 'You' ? 'Your question' : who}: ${clip(body, 70)}`.slice(0, 90), ask: { text: body.slice(0, 4000), question, from: who, space, message, thread, dm, spaceName, url, at } })
  log(t, space ? `Asked by ${who} in Google Chat` : 'You asked it here')
  changed()
  pump()
  return view(t)
}

async function launchAsk (t) {
  Object.assign(t, { status: 'running', startedAt: Date.now(), note: '', reported: false, reminded: false, round: (t.round || 0) + 1 })
  t.firstStartedAt ||= Date.now()
  changed()
  try {
    let chat = agent.getChat(t.chatId)
    let sha = ''
    if (!chat) {
      const reader = await git.readerWorktree(repo)
      sha = reader.sha
      chat = await agent.createChat({ title: t.title, repo: repo.name, model: cfg.askModel, permissionMode: 'default', cwd: reader.dir, kind: 'ask', meta: { taskId: t.id } })
      Object.assign(t, { chatId: chat.id, develop: sha })
      log(t, `The answer agent started: read-only, on ${repo.baseBranch} at ${sha}`)
    }
    agent.send(chat.id, t.followUp || askPrompt(t, sha))
    t.followUp = ''
  } catch (e) {
    Object.assign(t, { status: 'failed', error: e.message })
    log(t, `Could not start: ${e.message}`)
  }
  changed()
}

function askPrompt (t, sha) {
  const a = t.ask
  const who = a.from === 'You' ? 'The user asks' : `${a.from} asked the user ${a.dm ? 'in a direct message on Google Chat' : `in ${a.spaceName || 'a space'} on Google Chat`}`
  return `${who}${a.at ? ` (${new Date(a.at).toLocaleString('en-GB')})` : ''}${a.url ? ` · ${a.url}` : ''}:

"""
${a.text}
"""
${a.question ? `\nThe Brain's reading of it: ${a.question}\n` : ''}
This folder is ${repo.remote}/${repo.baseBranch} at ${sha || 'its latest commit'}, read-only.${a.space ? ' If the message refers to something said earlier, read the thread with chat_thread first.' : ' The user asked this here themselves, so there is no one to reply to: leave reply out.'} Answer it, then call answer.`
}

function askTurnEnd (t, { chatId, ok, last, stopped }) {
  const setAnswer = r => { t.result = { confidence: 'low', needsBuilder: false, ...r, at: Date.now() }; t.reportedAt = Date.now() }
  if (t.reported) {
    t.reported = false
    Object.assign(t, { status: 'ready', finishedAt: Date.now(), error: '' })
  } else if (t.status === 'running') {
    if (stopped) {
      Object.assign(t, { status: 'question', finishedAt: Date.now() })
      log(t, 'Stopped')
    } else if (!ok && /max.?turns/i.test(last || '')) {
      // out of steps: what it has is not an answer, so the builder is the next step
      setAnswer({ answer: `It ran out of its ${cfg.askMaxTurns} steps before it could answer.`, needsBuilder: true, builderWhy: 'The question needs more than a quick read-only check', builderMode: 'investigate' })
      Object.assign(t, { status: 'ready', finishedAt: Date.now() })
    } else if (!ok) {
      Object.assign(t, { status: 'failed', error: (last || 'The answer agent stopped').slice(0, 500), finishedAt: Date.now() })
      log(t, `Failed: ${t.error.slice(0, 200)}`)
    } else if (!t.reminded) {
      t.reminded = true
      try { agent.send(chatId, 'You ended without calling answer. Call it now with your answer.') } catch {}
      return changed()
    } else {
      setAnswer({ answer: (last || '').slice(0, 2000) || 'It ended without an answer.' })
      Object.assign(t, { status: 'ready', finishedAt: Date.now() })
    }
  }
  const r = t.result
  if (t.status === 'ready' && r && t.toldAt !== r.at) {
    t.toldAt = r.at
    log(t, `Answered, ${r.confidence} confidence${r.needsBuilder ? ` · needs a builder: ${r.builderWhy}` : ''}`)
    notify({ title: `Answer ready: ${t.ask.from === 'You' ? 'your question' : t.ask.from}`.slice(0, 60), body: r.needsBuilder ? `Needs a builder: ${r.builderWhy}` : r.answer, chatId })
    agent.hooks.emit('task_event', { text: `The answer agent answered ${t.ask.from === 'You' ? "the user's own question" : `${t.ask.from}'s question`} "${clip(t.ask.text, 160)}": ${clip(r.answer, 300)}${r.needsBuilder ? ` It says a builder is needed: ${r.builderWhy}.` : ''} Its reply waits on the task card for the user's Send; do not draft another.`, low: true })
  }
  if (t.status !== 'running') t.phase = ''
  changed()
  pump()
}

// Send the reply to the person who asked, in Google Chat: only from the user's tap. text: the user's edit.
export async function sendAskReply (id, { text: edited } = {}) {
  const t = must(id)
  if (t.kind !== 'ask') throw http(409, 'This task is not a question')
  if (!t.ask.space) throw http(409, 'This question was not asked in Google Chat; copy the reply instead')
  if (t.ask.replySentAt) throw http(409, `The reply was already sent to ${t.ask.from}`)
  if (busyChat(t) || t.status === 'running') throw http(409, 'The answer agent is still working')
  if (t.acting) throw http(409, `Already busy: ${t.acting}`)
  const body = String(edited ?? t.result?.reply ?? '').trim()
  if (!body) throw http(400, 'There is no reply to send')
  t.acting = 'sending the reply'
  changed()
  try {
    const g = await import('../mcp/gchat.js')
    await g.replyTo(t.ask.space, t.ask.dm ? '' : t.ask.thread, body)
  } catch (e) {
    log(t, `Sending the reply failed: ${e.message}`)
    throw http(502, `Not sent: ${e.message}`)
  } finally {
    t.acting = ''
    changed()
  }
  Object.assign(t.ask, { replySentAt: Date.now(), replySent: body })
  const line = `Sent the reply to ${t.ask.from} in Google Chat`
  log(t, line)
  audit(t, 'Send Google Chat reply', `${t.ask.from} (${t.ask.spaceName || t.ask.space}): ${body}`)
  if (!t.result?.needsBuilder || t.builderTaskId) Object.assign(t, { status: 'done', doneAt: Date.now() })
  if (t.chatId && agent.getChat(t.chatId)) agent.noteForNextTurn(t.chatId, `the user sent this reply to ${t.ask.from}: "${clip(body, 400)}".`)
  agent.hooks.emit('task_event', { text: `The user sent ${t.ask.from} the reply to their question in Google Chat.`, low: true })
  changed()
  return line
}

// Start builder: a ticket task (a builder's commits and PR go under a ticket) whose brief is what the answer agent
// found. ticket: the user's choice, else the one the answer named. mode: build or investigate, else the answer's.
export async function askToBuilder (id, { ticket, mode } = {}) {
  const t = must(id)
  if (t.kind !== 'ask') throw http(409, 'This task is not a question')
  if (busyChat(t) || t.status === 'running') throw http(409, 'The answer agent is still working')
  const had = t.builderTaskId && find(t.builderTaskId)
  if (had && LIVE.includes(had.status)) throw http(409, `A builder is already on it: "${had.title}"`)
  const r = t.result || {}
  const key = String(ticket || r.ticket || '').trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) throw http(400, 'Which Jira ticket is this work for (FM-1234)? A builder\'s commits and PR go under a ticket.')
  const how = mode || r.builderMode || 'build'
  const brief = [
    `${t.ask.from === 'You' ? 'The user asked' : `${t.ask.from} asked the user in Google Chat`}: "${clip(t.ask.text, 800)}"`,
    `The answer agent found (${r.confidence || 'low'} confidence): ${r.answer || 'nothing yet'}`,
    r.brief && `Its brief for you: ${r.brief}`,
    r.builderWhy && `Why a builder: ${r.builderWhy}`
  ].filter(Boolean).join('\n')
  const open = st.tasks.find(x => x.ticket === key && LIVE.includes(x.status))
  let b
  if (open && open.status !== 'offered') throw http(409, `${key} already has a task: "${open.title}" (${open.status}). Tell its builder in that chat.`)
  if (open) {
    Object.assign(open, { brief, briefFrom: 'ask', fromAsk: t.id })
    start(open.id, { mode: how })
    b = open
  } else {
    let tk = st.tickets.find(k => k.key === key)
    if (!tk) {
      const f = !jira.hasToken() ? {} : await jira.getIssue(key, ['summary', 'issuetype', 'priority', 'labels', 'status']).then(i => i.fields || {}, () => ({}))
      tk = { key, summary: f.summary || key, type: f.issuetype?.name, priority: f.priority?.name, labels: f.labels || [], status: f.status?.name }
    }
    b = ticketTask(tk, { mode: how })
    Object.assign(b, { brief, briefFrom: 'ask', fromAsk: t.id })
    log(b, `From a question${t.ask.from === 'You' ? '' : ` by ${t.ask.from}`}: you tapped Start builder`)
  }
  t.builderTaskId = b.id
  const line = `A builder ${how === 'investigate' ? 'investigates' : 'works on'} ${key}, starting from the answer`
  log(t, line)
  if (!r.reply || !t.ask.space || t.ask.replySentAt) Object.assign(t, { status: 'done', doneAt: Date.now() })
  changed()
  pump()
  return line
}

// ---------- start-up ----------

export function startTasks () {
  // a task cut off by a restart carries on in its own chat (twice means stop)
  for (const t of st.tasks) {
    if (t.status !== 'running') continue
    t.restarts = (t.restarts || 0) + 1
    if (t.restarts > 2) Object.assign(t, { status: 'failed', error: 'Agent Hub restarted during this task three times' })
    else if (t.kind === 'ask') Object.assign(t, { status: 'queued', queuedAt: Date.now(), followUp: t.chatId ? 'Agent Hub restarted while you were answering. Carry on from where you got to, then call answer.' : '' })
    else Object.assign(t, { status: 'queued', queuedAt: Date.now(), followUp: 'Agent Hub restarted while you were working on this task. Check where you got to (git status, git diff) and carry on, then call report_result. Its check of code-review and QA counts only source files in this worktree, not tests, docs or files elsewhere (a fix to that check came with this restart): if both already ran after your last source change, do not run them again, just report.' })
  }
  for (const t of st.tasks) t.acting = ''
  // a task's files committed outside Agent Hub since its report (by hand, or by Claude on the user's ask): marked
  // committed, so its card stops offering Commit & push
  for (const t of st.tasks) {
    const r = t.result
    if (!r?.files?.length || r.committed || !t.worktree || !fs.existsSync(t.worktree) || !['ready', 'question', 'blocked'].includes(t.status)) continue
    git.committedSince(t.worktree, r.files, (t.reportedAt || 0) - 60e3).then(c => {
      if (!c) return
      r.committed = c.sha
      ;(t.commits ||= []).push({ sha: c.sha, message: c.message, branch: t.branch, at: c.at, outside: true })
      log(t, `Committed outside Agent Hub as ${c.sha}`)
      maybeDone(t)
      changed()
    }, () => {})
  }
  // commit messages reported before the hook rule was checked (tenant= in front, 1h30m): fixed while still uncommitted
  for (const t of st.tasks) {
    const r = t.result
    if (!r?.commitMessage || r.committed) continue
    const cm = commitMessage(r.commitMessage)
    if (cm.message !== r.commitMessage && cm.ok) {
      if (cm.tenant && !r.prTitle) r.prTitle = `tenant=${cm.tenant} ${cm.message}`
      r.commitMessage = cm.message
    }
  }
  changed()
  if (!cfg.enabled) return
  setTimeout(pump, 20e3)
  setTimeout(() => pollJira(), 40e3)
  setInterval(() => pollJira(), cfg.jiraEveryMinutes * 60e3)
  setInterval(watchLong, 5 * 60e3)
  setInterval(watchReady, 2 * 60e3)
}

// Is there live work for this PR, branch or ticket? The Brain checks before it proposes the same work again.
export const activeFor = ({ pr, branch, ticket } = {}) => st.tasks.find(t => LIVE.includes(t.status) && t.status !== 'offered' &&
  ((pr && t.pr === pr) || (branch && t.branch === branch) || (ticket && t.ticket === String(ticket).toUpperCase())))
export const pollNow = () => pollJira().then(status)

// The day in numbers, to tune the flow from evidence: each task's cost (its chat's total so far), review and QA rounds,
// and minutes from its first start to its first commit; the Brain's and the learner's cost; the rest of Agent Hub.
export function report (date = new Date().toLocaleDateString('en-CA')) {
  const on = ts => !!ts && new Date(ts).toLocaleDateString('en-CA') === date
  const chats = agent.listChats()
  const money = n => Math.round((n || 0) * 100) / 100
  const sum = list => money(list.reduce((n, c) => n + (c.costUsd || 0), 0))
  const rows = st.tasks.filter(t => (t.log || []).some(l => on(l.at))).map(t => {
    const shipAt = t.commits?.[0]?.at
    return {
      id: t.id, title: t.title, status: t.status, planOrder: t.planOrder ?? null,
      costUsd: money(agent.getChat(t.chatId)?.costUsd || t.costUsd),
      reviewRounds: t.reviewRounds || 0, qaRuns: t.qaRuns || 0,
      minutesToCommit: shipAt && t.firstStartedAt ? Math.round((shipAt - t.firstStartedAt) / 60e3) : null
    }
  })
  const brain = chats.filter(c => c.kind === 'brain' && c.meta?.dayId === date)
  const learner = chats.filter(c => c.kind === 'brain-learner' && on(c.createdAt))
  const yours = chats.filter(c => !c.kind && on(c.createdAt))
  return {
    date,
    tasks: rows,
    totals: {
      tasks: money(rows.reduce((n, r) => n + r.costUsd, 0)),
      brain: sum(brain), brainSessions: brain.length,
      learner: sum(learner), learnerRuns: learner.length,
      yourChats: sum(yours),
      agentHub: money(load('usage.json', {})[date]) // everything Agent Hub ran that day
    }
  }
}
