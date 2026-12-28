// The task flow: one chat and one worktree per task, up to `slots` builders at once.
//   - New review comments on the user's open PRs start a task by themselves (the PR watcher's review_comments).
//   - Tickets newly assigned to the user wait for Start, except ones labelled ai-ready, which start by themselves.
//     With tasks.assigned on (for a demo, 2026-12-14), every ticket newly assigned to the user starts by itself.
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
import { DONE_DAYS } from './board.js'
import { config, dataDir, root } from './config.js'
import * as attach from './files.js'
import * as score from './scorecard.js'
import * as poster from './poster.js'
import { isCheckable, runChecks } from './quickcheck.js'
import * as mentions from './mentions.js'
import * as triage from './triage.js'
import * as existing from './existing.js'
import * as git from './git.js'
import * as jira from './jira.js'
import { notify } from './notify.js'
import { dbQueryTool, isDatabase, mcpServersFor } from './dbtools.js'
import { append, load, save } from './store.js'
import { describe as describeLocal, toLocal } from './tolocal.js'
import { shortTitle } from './watcher.js'
import { readMessage } from './who.js'

const cfg = {
  enabled: true,
  slots: 2, // builders at once
  minFreeGb: 3, // a second builder starts only with this much memory free
  model: config.brain?.models?.builder || 'claude-opus-5-6',
  prComments: true, // new review comments start a task by themselves
  aiReady: true, // tickets labelled ai-ready start by themselves
  assigned: false, // every ticket newly assigned to the user starts by itself, labelled or not (on for the demo)
  jiraEveryMinutes: 5,
  maxRounds: 3,
  checksFirst: true, // code-review starts only after lint and the related tests passed on this code (quickChecks)
  recheck: { files: 3, lines: 40 }, // a change up to this size since the last code-review (or QA) needs a quick check, not the whole round again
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
  // a new round of review comments starts in a new session even when the chat was not quiet, once its conversation passed
  // this size and the builder left handover notes (0: off). Before it, a round cost $6.5 on average (22 rounds to 25 Dec 2026).
  freshRoundAboveTokens: 150_000, // at 120k a new session saves almost nothing: it reads the code again
  freshBaselineUsd: 6.5,
  freshTrialRounds: 5, // after this many such rounds the user gets the comparison
  // the answer agent: a question from Google Chat answered read-only on develop before any builder (see "asks")
  askModel: 'claude-sonnet-5-5',
  askMaxTurns: 40, // steps per turn; it hands back "needs a builder" when that is not enough
  chatGroupMinutes: 30, // a person's Chat messages this close together are one conversation, with one task and one reply (0: off)
  chatHoldSeconds: 45, // a new Chat message waits this long for the ones sent with it, before the answer agent starts
  askSlots: 1, // questions answered at once, beside the builders' slots
  askMcp: ['staging', 'postgres', 'postgres_fams_prod'], // databases it may read (one SELECT at a time)
  // a Jira comment that mentions the user, on any ticket, goes to the answer agent (mentions.js)
  jiraMentions: true,
  mentionsEveryMinutes: 5,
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
  const checkedAt = k => Math.max(chat?.[`${k}At`] || 0, chat?.[`${k}OkAt`] || 0) // OkAt: a small change since, checked on its own
  if (checkedAt('reviewed') < changedAt) return { ok: false, why: 'code-review has not run since the last code change', force: true }
  if (checkedAt('lessons') < changedAt) return { ok: false, why: 'The review lessons were not checked since the last code change', force: true }
  if (checkedAt('qa') < changedAt) return { ok: false, why: 'The qa agent has not run since the last code change', force: true }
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
  if (/^(Agent|Task)$/.test(tool) && /^fams-(backend|frontend)-expert$/.test(input.subagent_type || '')) return `${/backend/.test(input.subagent_type) ? 'Backend' : 'Frontend'} expert working`
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return 'Changing code'
  if (tool === 'mcp__tasks__quick_checks') return 'Lint and tests'
  if (/^mcp__(postgres|staging)/.test(tool) || /^mcp__(tasks|brain)__db_query$/.test(tool)) return 'Querying the database'
  if (/^mcp__(playwright|claude-in-chrome)__/.test(tool)) return 'Checking in the browser'
  if (tool === 'Bash' && /\b(jest|vitest|npm\s+(run\s+)?test|eslint|prettier|lint)\b/.test(input.command || '')) return 'Running tests and lint'
  if (/^(Read|Grep|Glob)$/.test(tool) || /^mcp__tasks__jira_(issue|attachments)$/.test(tool)) return 'Reading'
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
const view = ({ runComments, newComments, handover, settled, ...t }) => ({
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
  mergePending: !!(t.mergeCommit && !t.mergeCommit.pushed),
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
    paused: st.paused?.at || 0, // the user stopped the builders: nothing starts until Resume
    minFreeGb: cfg.minFreeGb,
    freeGb: Math.round(freeGb() * 10) / 10,
    autoStart: { prComments: cfg.prComments, aiReady: cfg.aiReady, assigned: !!cfg.assigned },
    browser: { chatId: b.chatId, title: b.chatId ? title(b.chatId) : '', since: b.since, waiting: b.waiting.map(title) },
    // the newest 80, and every older task that is not finished: a chat finds its card (Ship) in this list
    tasks: st.tasks.filter((t, i) => i < 80 || !['done', 'closed'].includes(t.status)).map(view),
    queue: queueOrder().map(t => t.id), // the order queued tasks will run in
    tickets: st.tickets.map(k => ({ ...k, taskId: open.get(k.key) || '', pr: openPrFor(k.key, prs) })),
    ticketsAt: st.ticketsAt,
    ticketsError: st.ticketsError,
    jira: jira.hasToken()
  }
}

// What the tickets dashboard is built from (board.js): the user's Jira tickets, open and lately done, and every task
export const boardData = () => ({
  tickets: st.tickets,
  done: st.doneTickets || [],
  tasks: st.tasks.map(view),
  ticketsAt: st.ticketsAt,
  ticketsError: st.ticketsError,
  jira: jira.hasToken()
})

// ---------- the builder's session ----------

const TASK_NOTE = `You are a builder in Agent Hub's task flow. You work on one task in this chat and this git worktree. The user reads this chat on their phone and decides everything that leaves this machine.

Rules:
- Never commit, stash or push, never post to Bitbucket, never message anyone: the system blocks these. Agent Hub commits exactly the files you list in report_result, pushes, posts your reply drafts and opens PRs, but only when the user taps the button or types it in this chat.
- Jira: Agent Hub moves a code ticket along by itself (In Progress when you start, Preview Testing when the PR is up, Develop Testing after the merge), and Jira logs a commit's #time when it is pushed. For work that ends without a PR (a data change, a config, an investigation), when it is done: move the ticket to the status the team expects next with jira_move, and log the time it took with jira_log_time, once. When the ticket needs a comment for the team (what was done, a question for the reporter, a heads-up to someone), post it with jira_comment: write @Name where someone should be notified and list the name in mention. A poster agent checks it and posts it exactly as written. All three act as the user, under their name, so do them yourself instead of asking the user to, and never tell the user to post a comment you could post. Tell them in your report what you moved, logged and posted.
- node_modules is already installed here (a link to a shared install). Never run npm ci or npm install.
- Before each phase (reading code, writing code, querying the database), check the available skills and invoke every one that fits (fams-frontend, fams-framework, fams-database and the rest), and follow it. Search inside the folder you need, not the whole repo, and keep tool output short (tail, grep).
- The repo's experts (Agent tool): fams-backend-expert (src/modules APIs, libs, jobs, SQL, migrations) and fams-frontend-expert (Vue, Quasar, stores, styling). Each edits only its own layer and loads the repo's skills itself. Use them when a task needs real work in both layers, or is large in one: settle the API contract first, then give each one scoped brief (the files, the contract, the acceptance criteria), both in one message so they work at the same time, and wait for both. Read their diff yourself before code-review: you answer for it. A small fix, or one in a few files, you do yourself: an expert starts from nothing and costs more. They never commit. The qa agent below stays the one that verifies; do not run fams-qa-expert as well.
- The repo's security-reviewer (Agent tool) only reads and reports. Run it when check_plan names it, or when your change alters who may call an API or which organisation's rows a query returns, on those files only. Not for any other change.
- Before you report a code change as ready, both of these must have run, in this order. Before you start either one, call check_plan and do exactly what it says: after the first round, a small change needs only a quick check (lint, the tests that cover it), a bigger one only the part that changed. Never repeat a whole round by habit: it is the biggest cost of a task. Collect all the findings of a round and fix them together, not one at a time. Agent Hub checks this, and Commit & push stays off until it is met. Before code-review, call quick_checks: Agent Hub runs lint and the tests that cover your changed files and gives you the review lessons; code-review is refused until it has passed on this code. So write the tests for your change first, and fix simple mistakes there, not after a review:
  1. The code-review skill (Skill code-review with the args check_plan gives) on your uncommitted diff, also checked against the review lessons for the files you changed: run node "${path.join(root, 'scripts', 'lessons.mjs').split(path.sep).join('/')}" --diff . and pass what it prints to the review (a repeat of any lesson is a finding). The lessons go with every code-review run. In report_result, list in review.lessons the ids of the lessons the review caught as repeated. Fix every "must fix" and "could break" finding, then ask check_plan what that fix needs. Do not change code for a "check intent" finding or a design question: put it to the user (a your-call point, or status question). A suggestion to add a test is not a reason for another round: add the test if it is cheap, without running code-review again for a test-only change.
  2. The qa agent (Agent tool, subagent_type "qa"), once, at the end, after code-review is clean: not after each fix. Give it a short brief: the changed files, the points or acceptance criteria, and what to check. Tell it that the dev servers on localhost:3000 and :5173 run the user's main checkout, not this worktree. For a frontend change it starts this worktree's own Vite with one command, node "${path.join(root, 'scripts', 'qa-worktree.mjs').split(path.sep).join('/')}" start <this worktree's path>, which prints the port and the Playwright route that sends the app's :5173 requests there (no route = the BEFORE pass), and stops it afterwards with the same command and stop. Its saved "Worktree A/B UI pass" memory covers the rest; it should not build its own setup. For a small frontend-only change that a unit test covers (the test fails on the old code and passes on the fix), tell it to run lint, the relevant tests and the tiers that need no browser, and to skip the browser pass; run the browser pass when the ticket is about what the screen shows or does and no test covers it. When QA fails, fix it, then follow check_plan: qa again on the failed checks only, and code-review only when the fix is big. A failure your change did not cause (the unchanged code fails the same way) is pre-existing: show the proof and do not fix it. QA that could not run (no dev server, no database) is blocked, never passed.
  Only source files in this worktree count as code changes: tests, docs and files elsewhere (scratch scripts, screenshots) do not. At most ${cfg.maxRounds} rounds of fix, review and QA. Then stop with status blocked: what still fails and what you tried.
- Sub-agents here run on Sonnet. There are no claude.ai connectors in this session: read Jira with jira_issue, and a ticket's attachments (screenshots, PDFs, spreadsheets) with jira_attachments, which saves them for the Read tool. Open a Figma link in the user's Chrome (Claude in Chrome) to look at a design.
- Databases: one tool, db_query (database + one read-only SELECT), in place of the mcp__postgres_*__query and mcp__staging__query tools; a database starts on its first query. Tell the qa agent to use db_query too. Its Playwright tools are added when it starts.
- Handover notes go with every report (handover): this conversation may not be there in the next round. Write down what you would want to know if you started again: why you chose this way, what failed, what the user told you, what took you long to find. What the diff, the ticket or the points already say does not belong there.
- End every turn in which you changed code, or were asked to, with report_result. It replaces your previous report, so it covers everything in this task not yet committed or replied to.
- Reply drafts are in the user's voice: short, specific and polite, one per review comment, with no mention of AI. Write {commit} where the commit hash goes; Agent Hub fills it in.
- The commit message is one line that starts with the type: <type>: <ticket> #time <duration> <message>, for example "fix: fm-7688 #time 1h 30m keep the drawer's event on up/down". The repo's commit-msg hook rejects anything else, so no tenant= in front (that goes only in a PR title, as tenant=<tenant> plus the commit message; the tenant comes from TENANT in this checkout's .env, iwmp when it is not set). Hours and minutes take a space: 1h 30m, never 1h30m.
${CHROME_NOTE}`

const jiraTools = () => !jira.hasToken() ? [] : [
  tool('jira_issue', 'Read one Jira issue, read-only and as the user: fields, description, links, the list of attachments and the last comments.', { key: z.string(), comments: z.number().optional() },
    async a => { try { return text(await jira.issueText(a.key, Math.min(a.comments || 8, 20))) } catch (e) { return failed(e.message) } }),
  tool('jira_attachments', 'Save a Jira issue\'s attachments (screenshots, PDFs, spreadsheets, documents) on this machine, read-only and as the user, and get each file\'s path to open with the Read tool. All of them, or only the file names you give.',
    { key: z.string(), names: z.array(z.string()).optional().describe('only these attachments, by file name; all when left out') },
    async a => { try { return text(attach.attachmentsText(a.key.toUpperCase(), await attach.jiraAttachments(a.key, { names: a.names }))) } catch (e) { return failed(e.message) } }),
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
  review: z.object({
    ran: z.boolean(),
    summary: z.string(),
    lessons: z.array(z.string()).optional().describe('the ids of review lessons ([abc123] in the lessons list) that this diff repeated and the review caught, fixed or not; empty when none')
  }).optional().describe('the code-review skill\'s result'),
  qa: z.object({ status: z.enum(['passed', 'failed', 'blocked', 'not-run']), summary: z.string() }).optional().describe('the qa agent\'s result'),
  quickCheck: z.string().optional().describe('only when check_plan asks for a quick check: the lint and test commands you ran after the last change, and their result'),
  replies: z.array(z.object({ commentId: z.number().optional().describe('the comment to reply to; none for a general PR comment'), text: z.string() })).optional().describe('reply drafts for PR review comments'),
  commitMessage: z.string().optional(),
  prTitle: z.string().optional().describe('for a ticket: tenant=<tenant> plus the commit message'),
  prDescription: z.string().optional().describe('for a ticket: what changed and why, how it was tested, the ticket link'),
  question: z.string().optional().describe('for status question: the question, with the options'),
  handover: z.object({
    decisions: z.array(z.string()).describe('each choice you made or the user made, and why, including limits the user set ("do not touch the list page")'),
    tried: z.array(z.string()).describe('what you tried or considered that did not work or was turned down, and why'),
    facts: z.array(z.string()).describe('what you found out that took work to find: file:line, a query and its result, how to reproduce it, how to run its tests'),
    open: z.array(z.string()).describe('what is not checked, not finished or still a risk; it replaces the list in your last report')
  }).describe('notes for a builder who takes over without this conversation: a later round may start in a new session that has only these notes, the report and the user\'s messages. One sentence each, exact names and paths. Only what is new or changed since your last report: earlier decisions, tried and facts are kept. Empty lists are fine')
}

// The builder's notes for whoever takes over, gathered over all its reports: what a new session cannot read from the code
// or the ticket. When two notes disagree, the later one counts.
const NOTES = { decisions: 'Decisions, and why', tried: 'Tried or turned down (do not try again without a new reason)', facts: 'Found out (check it again if the code there has changed)' }
export function keepNotes (t, h) {
  if (!h) return
  const kept = t.handover || {}
  for (const k of Object.keys(NOTES)) {
    const had = kept[k] || []
    const fresh = (h[k] || []).map(s => clip(String(s).trim(), 400)).filter(s => s && !had.some(x => x.text.toLowerCase() === s.toLowerCase()))
    kept[k] = [...had, ...fresh.map(text => ({ text, at: Date.now() }))].slice(-30)
  }
  kept.open = (h.open || []).map(s => clip(String(s).trim(), 400)).filter(Boolean).slice(0, 15)
  t.handover = kept
}
// points of a report that is finished with (committed, or its replies posted): the next report replaces it, but a later
// round must not take them up again
function keepSettled (t) {
  const r = t.result
  if (!r?.points?.length || !(r.committed || r.replies?.some(x => x.postedAt))) return
  const had = t.settled || []
  t.settled = [...had, ...r.points.filter(p => !had.some(x => x.point === p.point)).map(p => ({ point: clip(p.point, 160), verdict: p.verdict, note: clip(p.note, 200) }))].slice(-40)
}

// A lesson the review caught in this task's diff counts once per task (L.caught). Next to how often its mistake still
// reached a reviewer (hits), that shows whether the lesson works. Unknown ids are left out.
const LESSONS_CLI = path.join(root, 'scripts', 'lessons.mjs').split(path.sep).join('/')
function countCatches (t, ids = []) {
  const known = new Set(L.all().map(l => l.id))
  const fresh = [...new Set((ids || []).map(x => String(x).replace(/[[\]\s]/g, '')))].filter(id => known.has(id) && !(t.lessonCatches || []).includes(id))
  if (!fresh.length) return []
  L.caught(fresh)
  ;(t.lessonCatches ||= []).push(...fresh)
  log(t, `code-review caught ${fresh.length === 1 ? 'a repeat of lesson' : `repeats of ${fresh.length} lessons:`} ${fresh.join(', ')}`)
  return fresh
}

// ---------- how much checking a change needs (the user's decision, 2026-12-25) ----------
// Any edit used to ask for the whole code-review and QA again: tasks with three or more rounds cost about three times
// the others. Now it depends on what changed since the last real code-review and QA (git snapshots, agent.js guard).
// Small changes add up: they are always measured from that last round, never from the last quick check.
// pure: delta = [{ file, lines }], or null when it is not known
export function recheckLevel (delta, rules = cfg.recheck) {
  if (!delta || !rules) return { level: 'full', files: [], lines: 0 }
  const code = delta.filter(d => agent.isSource(d.file))
  const files = code.map(d => d.file)
  const lines = code.reduce((n, d) => n + d.lines, 0)
  const level = !code.length ? 'none' : files.length > rules.files || lines > rules.lines || files.some(f => agent.REVIEW.sensitive.test(f)) ? 'full' : 'quick'
  return { level, files, lines }
}
async function recheck (t, chat) {
  const c = agent.getChat(chat.id) || {}
  const now = c.reviewedTree || c.qaTree ? await git.snapshotTree(t.worktree).catch(() => '') : ''
  const since = async tree => recheckLevel(tree && now ? await git.treeDelta(t.worktree, tree, now).catch(() => null) : null)
  const [review, qa] = await Promise.all([since(c.reviewedTree), since(c.qaTree)])
  // a fix for something QA failed is proven by QA, on that check alone
  if (qa.level !== 'full' && (t.qaLast === 'failed' || t.result?.qa?.status === 'failed')) qa.level = 'failed'
  return { review, qa }
}
// Why this code-review or QA run is not needed, or '': one already ran on this code in the same run of the builder, and
// at most a small change came after it. Asked again for the very same code, it goes through: the builder may have a
// reason (a review that broke off, a check QA could not do), and this must never leave a task stuck.
export async function repeatWhy (chat, what) {
  return await askedAgain(chat, what) || (what === 'review' ? await checksWhy(chat) : '')
}

// ---------- the cheap checks before a code-review ----------
//
// A review costs dollars and lint and tests cost nothing, so they go first: code-review is refused until quick_checks
// passed on the code as it is. Agent Hub runs them (quickcheck.js). What cannot run here is named and does not hold it up,
// and a test that failed before the change can be named with how the builder knows.

const checkedNow = async t => {
  if (!t.checked?.ok) return false
  const now = await git.snapshotTree(t.worktree).catch(() => '')
  if (!now || !t.checked.tree) return true // no snapshot to compare with: never stuck on that
  const delta = await git.treeDelta(t.worktree, t.checked.tree, now).catch(() => [])
  return !delta.some(d => agent.isSource(d.file) && isCheckable(d.file))
}
const toCheck = async t => (await git.ownChanges(t.worktree).catch(() => [])).filter(f => isCheckable(f) && fs.existsSync(path.join(t.worktree, f)))
export async function checksWhy (chat) {
  const t = taskOfChat(chat.id)
  if (!cfg.checksFirst || !t?.worktree || !(await toCheck(t)).some(agent.isSource) || await checkedNow(t)) return ''
  return `Not yet: run quick_checks first. ${!t.checked ? 'Lint and the tests of the changed files have not run on this code.' : t.checked.ok ? 'The code changed since they last passed.' : 'They failed the last time.'} It is free and takes seconds to a few minutes. Fix what it finds, then start code-review.`
}
export async function quickChecks (chat, { alreadyFailing = [] } = {}, run = runChecks) {
  const t = taskOfChat(chat.id)
  if (!t) return failed('This chat has no task any more.')
  const files = await toCheck(t)
  if (!files.length) return text('No code file changed, so there is nothing to check.')
  const tree = await git.snapshotTree(t.worktree).catch(() => '')
  const parts = await run(t.worktree, files).catch(e => [{ name: 'Checks', note: `could not run: ${e.message}` }])
  const known = alreadyFailing.filter(k => k.name?.trim() && k.why?.trim())
  const isKnown = f => known.some(k => `${f.file} ${f.name}`.toLowerCase().includes(k.name.trim().toLowerCase()))
  const bad = parts.flatMap(p => (p.failed || []).filter(f => !isKnown(f)).map(f => ({ ...f, by: p.name })))
  const passed = parts.flatMap(p => (p.failed || []).filter(isKnown))
  const line = parts.map(p => p.note ? `${p.name}: ${p.note}` : p.name === 'Lint' ? `Lint: ${p.failed.length ? `${p.failed.length} error(s)` : 'clean'}` : `${p.name}: ${p.failed.length ? `${p.failed.length} failed` : p.total ? `${p.total} tests passed` : 'no tests cover these files'}`).join(' · ')
  t.checked = { at: Date.now(), ok: !bad.length, tree, line, runs: (t.checked?.runs || 0) + 1, caught: (t.checked?.caught || 0) + (bad.length ? 1 : 0) }
  log(t, `Checks before review ${bad.length ? 'found something to fix' : 'passed'}: ${line}${passed.length ? ` · ${passed.length} counted as failing before the change: ${clip(known.map(k => `${k.name} (${k.why})`).join('; '), 200)}` : ''}`)
  changed()
  const also = parts.filter(p => p.also).map(p => p.also)
  if (bad.length) {
    return failed([`Not ready for code-review. ${line}`,
      ...bad.slice(0, 15).map(f => `- ${f.by} ${f.file} · ${f.name}: ${f.why}`), bad.length > 15 ? `- and ${bad.length - 15} more` : '',
      'Fix these and call quick_checks again. If one failed before your change too, do not fix it: check that it does (for example on origin/develop in the user\'s main checkout, read-only), then name it in alreadyFailing with how you know.'].filter(Boolean).join('\n'))
  }
  const lessons = await new Promise(resolve => execFile(process.execPath, [LESSONS_CLI, '--diff', t.worktree], { windowsHide: true, timeout: 30e3, maxBuffer: 5e6 }, (e, out) => resolve(e ? '' : out.trim())))
  if (lessons) agent.markRechecked(chat.id, { lessonsAt: Date.now() })
  return text([`Passed. ${line}${also.length ? ` (${also.join('; ')})` : ''}`,
    lessons ? `Now go through your diff with these review lessons and fix every repeat before you start code-review (then call quick_checks again if you changed code). Pass them on to code-review too.\n\n${lessons}` : 'Next: check_plan, then code-review.'].join('\n'))
}

async function askedAgain (chat, what) {
  const t = taskOfChat(chat.id)
  const c = agent.getChat(chat.id) || {}
  const ran = what === 'review' ? c.reviewedAt : c.qaAt
  if (!t || !ran || !(what === 'review' ? c.reviewedTree : c.qaTree) || ran < (t.startedAt || 0)) return ''
  const x = (await recheck(t, chat))[what]
  if (!['none', 'quick'].includes(x.level)) return ''
  const key = `${what}:${x.files.join()}:${x.lines}:${ran}`
  if (t.repeatAsked === key) return ''
  t.repeatAsked = key
  const name = what === 'review' ? 'code-review' : 'the qa agent'
  log(t, `Skipped a repeat of ${name}: ${x.level === 'none' ? 'no source change' : `only ${sizeOf(x)} changed`} since it last ran`)
  changed()
  return `Not needed: ${name} already ran on this code, and ${x.level === 'none' ? 'no source file changed since' : `only ${sizeOf(x)} changed since`}. ${x.level === 'none' ? 'Go on with the next step.' : 'Do the quick check instead: re-read those lines, run lint and the tests that cover them, and give what you ran in report_result as quickCheck.'} If the last run broke off before it finished, call it again and it will run.`
}
const sizeOf = x => `${x.lines} line${x.lines === 1 ? '' : 's'} in ${x.files.join(', ')}`
// check_plan: what the builder still has to run, for the change as it is now (exported for tests)
export async function checkPlan (chat) {
  const t = taskOfChat(chat.id)
  if (!t) return failed('This chat has no task any more.')
  const c = agent.getChat(chat.id) || {}
  const { review, qa } = await recheck(t, chat)
  const out = []
  if ((!c.reviewedAt || review.level === 'full') && await checksWhy(chat)) out.push('quick_checks: run it first. code-review does not start before lint and the related tests pass.')
  if (!c.reviewedAt) {
    const files = (await git.changedFiles(t.worktree).catch(() => [])).filter(agent.isSource)
    const size = await git.changeSize(t.worktree, files).catch(() => null)
    const first = recheckLevel(size && files.map((file, i) => ({ file, lines: i ? 0 : size.added + size.removed })))
    out.push(`code-review: first run, on the whole diff, args "${first.level === 'quick' ? 'low' : 'medium'}", with the review lessons.`)
  } else if (review.level === 'full') out.push(`code-review: run it again, args "low", ${review.files.length ? `only on what changed since the last one (${sizeOf(review)}); the rest was reviewed already` : 'on the diff'}. Check the lessons again too.`)
  else out.push(review.level === 'none' ? 'code-review: nothing to do, no source change since the last one.' : `code-review: do NOT run it again. Only ${sizeOf(review)} changed since: re-read those lines yourself.`)
  // the repo's security reviewer, only for code where a mistake lets someone in
  const touched = (c.reviewedAt ? review.level === 'full' ? review.files : [] : (await git.changedFiles(t.worktree).catch(() => [])).filter(agent.isSource)).filter(f => agent.REVIEW.sensitive.test(f))
  if (touched.length) out.push(`security-reviewer agent: run it once beside code-review, on these files only: ${touched.join(', ')}. Fix what it finds that is real, together with code-review's findings.`)
  if (!c.qaAt) out.push('qa agent: first run, once, after code-review is clean.')
  else if (qa.level === 'full') out.push(`qa agent: run it again, only for the criteria these changes can affect${qa.files.length ? ` (${sizeOf(qa)})` : ''}; name them in its brief.`)
  else if (qa.level === 'failed') out.push('qa agent: its last run failed. Run it again on the failed checks only; name them in its brief and tell it to skip everything that passed.')
  else out.push(qa.level === 'none' ? 'qa agent: nothing to do, no source change since the last one.' : `qa agent: do NOT run it again, unless this change fixes something it failed (then only that check). Only ${sizeOf(qa)} changed since.`)
  if ([review.level, qa.level].includes('quick')) out.push('Quick check: call quick_checks (lint and the tests that cover those files), then give what you ran and its result in report_result as quickCheck, with the last code-review and QA results as they were.')
  return text(out.join('\n'))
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
    const need = c?.reviewedTree || c?.qaTree ? await recheck(t, chat) : null
    const small = x => !!need && ['none', 'quick'].includes(x.level)
    // edits made with a shell script leave no codeChangedAt: the snapshots show them
    const source = files.some(f => agent.isSource(f))
    const reviewStale = (c?.reviewedAt || 0) < changedAt || (source && !c?.reviewedAt) || !!(c?.reviewedTree && need?.review.files.length)
    const qaStale = (c?.qaAt || 0) < changedAt || (source && !c?.qaAt) || !!(c?.qaTree && need?.qa.files.length)
    if (reviewStale && !(c?.reviewedAt && small(need?.review))) return failed('Run the code-review skill first: too much changed since it last ran, or it has not run. Call check_plan: it says what to run, and on which files. Then report again.')
    const quick = [reviewStale && need.review, qaStale && c?.qaAt && small(need?.qa) && need.qa].filter(x => x && x.level === 'quick')
    if (quick.length && !a.quickCheck?.trim()) return failed(`Only ${sizeOf(quick[0])} changed since the last full check, so do not run it all again: run lint and the tests that cover those files, re-read those lines, and report again with what you ran and its result in quickCheck.`)
    if (!reviewStale && (c?.lessonsAt || 0) < changedAt) return failed(`Check the diff against the review lessons first: run node "${LESSONS_CLI}" --diff . and pass what it prints to code-review. It has not run since your last code change. Then report again.`)
    if (qaStale && !(c?.qaAt && small(need?.qa))) return failed('Run the qa agent (Agent tool, subagent_type "qa") first: too much changed since it last ran, it has not run, or its last run failed. Call check_plan: it says which checks to give it. Then report again.')
    if (a.qa?.status === 'failed') return failed('QA failed, so this is not ready. Fix it (then code-review and qa again), or report status blocked with what still fails.')
    if (!a.commitMessage?.trim()) return failed(`Add commitMessage, then report again. ${COMMIT_HELP}`)
    if (reviewStale || qaStale) {
      const at = Date.now()
      agent.markRechecked(chat.id, { ...(reviewStale ? { reviewedOkAt: at, lessonsOkAt: at } : {}), ...(qaStale ? { qaOkAt: at } : {}) })
      if (quick.length) log(t, `Quick check instead of a full round: ${sizeOf(quick[0])} changed since the last one. ${clip(a.quickCheck, 160)}`)
    }
  }
  if (a.commitMessage?.trim()) {
    const cm = commitMessage(a.commitMessage)
    if (!cm.ok) return failed(`commitMessage "${cm.message.slice(0, 120)}" would be rejected. ${COMMIT_HELP}`)
    a.commitMessage = cm.message
    if (cm.tenant && !a.prTitle) a.prTitle = `tenant=${cm.tenant} ${cm.message}`
  }
  const size = await git.changeSize(t.worktree, files).catch(() => ({ added: 0, removed: 0 }))
  const unlisted = [...changedNow].filter(f => !files.includes(f))
  keepSettled(t)
  keepNotes(t, a.handover)
  delete a.handover // kept on the task, over all reports
  // replies already posted stay posted; a new report only replaces the ones still waiting
  const posted = (t.result?.replies || []).filter(x => x.postedAt)
  t.result = { ...a, files, size, unlisted, replies: [...posted, ...(a.replies || []).filter(x => x.text?.trim()).map(x => ({ ...x, id: short() }))], at: Date.now() }
  t.reportedAt = Date.now()
  t.reported = true
  countCatches(t, a.review?.lessons)
  if (a.qa?.status && a.qa.status !== 'not-run') t.qaLast = a.qa.status // kept for the score: a later round without code change reports not-run
  changed()
  const noReplies = a.status === 'ready' && t.runKind === 'comments' && !a.replies?.length
  return text(`Reported${noReplies ? '. You gave no reply drafts: if the reviewers need answers, report again with replies' : ''}${unlisted.length ? `. Note: these changed files are not in files, so they will not be committed: ${unlisted.join(', ')}. If they are yours, report again with them; if they are leftovers (screenshots, logs), delete them.` : ''}. The user decides in this chat; you can stop now.`)
}

agent.registerKind('task', {
  note: () => TASK_NOTE + L.textFor('builder', { limit: 10, repoWide: true }),
  quiet: true, // tasks.js sends its own notifications
  noPosting: true,
  noCommits: true,
  repeatWhy: (chat, what) => repeatWhy(chat, what),
  postingWhy: 'Blocked: nothing leaves this machine from a task this way. Do not push, open PRs or message anyone. Jira goes only through jira_move, jira_log_time and jira_comment (a Jira comment: use jira_comment, not this tool or the browser). Put PR replies in report_result as drafts; Agent Hub posts them when the user says so.',
  maxTurnMinutes: 120,
  waitForDeps: true,
  subagentModel: cfg.subagentModel,
  reviewerModels: true, // code-review's reviewers: Opus for a big or sensitive diff (agent.js reviewerModel)
  lazyMcp: cfg.lazyMcp,
  options: chat => ({
    // only servers that are neither databases (db_query) nor added later (lazyMcp) start with the session
    mcpAllow: startingMcp(),
    allowedTools: ['mcp__tasks', 'mcp__claude-in-chrome'], // Chrome: limited in agent.js (look anywhere, act only on test sites)
    mcpServers: {
      tasks: createSdkMcpServer({
        name: 'tasks',
        version: '1.0.0',
        tools: [tool('report_result', 'Hand in your result: the verdict on each point, the files to commit, the code-review and QA results, reply drafts and the commit message. It replaces your previous report.', REPORT, a => onReport(chat, a)), tool('check_plan', 'What checking your change still needs: code-review and QA in full, on part of it, or only a quick check. Free and instant: call it after a code change, before you start either one.', {}, () => checkPlan(chat)), tool('quick_checks', 'Lint and the tests that cover your changed files, run by Agent Hub in this worktree, plus the review lessons for them. Free. Call it when your change is finished: code-review does not start before it has passed on the code as it is.', { alreadyFailing: z.array(z.object({ name: z.string().describe('the test or file, as quick_checks named it'), why: z.string().describe('how you know that it failed before your change') })).optional().describe('only for what failed before your change too') }, a => quickChecks(chat, a)), tool('earlier_chat', 'Search what was said earlier in this task\'s chat, by the user and by you, also in sessions before this one. For when the summary you started from does not say why something was done. Give one or two words.', { words: z.string() }, a => earlierChat(chat.id, a.words)), dbQueryTool(tool, repo.path, cfg.mcp), ...jiraTools(), ...jiraWriteTools(chat)].filter(Boolean)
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
  const sync = catchUp?.pushed ? `\nImportant: work for this ticket was pushed to ${repo.remote}/${t.branch} from somewhere else while this task was not running: ${catchUp.pushed.join('; ')}. Before anything else, compare it with what is here (git diff HEAD...${repo.remote}/${t.branch}). If it already covers the ticket, change nothing and report status question, saying so and asking whether to close this task.`
    : catchUp?.dirty ? `\nNote: ${repo.remote}/${t.branch} has ${catchUp.behind} commit(s) this worktree does not have, and there are uncommitted changes here, so it was not updated. Bring them in with git merge ${repo.remote}/${t.branch} once your changes allow it.`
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
${t.fromAsk ? 'The user started it from a question someone asked them in Google Chat.' : `It is assigned to the user; ${t.fromPlan ? "it is in today's plan, which the user approved" : t.auto ? (t.autoWhy === 'assigned' ? 'it started by itself when it was assigned to the user' : 'it is labelled ai-ready, so it started by itself') : 'the user tapped Start'}.`}
${where}${t.found ? `\nWork for this ticket exists already: ${t.found.lines.join('; ')}. ${t.foundOk ? 'The user has seen this and wants you to start all the same. ' : ''}Read it first (git log and git diff on that branch or commit), do not build again what is there, and say in your report what was missing.` : ''}${brief}`
  if (t.mode === 'investigate') {
    return `${head}

Investigate only: find the cause with evidence (file:line, data from the database, logs) and say what the fix would be and where. Do not change any code. Read the ticket with jira_issue first (description, comments, linked tickets), and open its attachments with jira_attachments and Read. Then call report_result with status ready, points = your findings (verdict finding), and no files. The user can tap Start fixing in this chat afterwards.`
  }
  return `${head}

1. Read the ticket with jira_issue: description, acceptance criteria, comments, linked tickets and Figma links. If it lists attachments, save them with jira_attachments and Read each one (screenshots and sheets often show the bug or the data the text leaves out). Post a short plan in this chat: what you will change, and where. If the ticket is unclear or needs a decision, call report_result with status question before writing code.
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

const PAUSED_NOTE = 'Builders are stopped. This starts when you press Resume builders.'
function pump () {
  clearTimeout(pumpTimer)
  if (!cfg.enabled) return
  const running = st.tasks.filter(t => t.status === 'running' && t.kind !== 'ask')
  let asking = st.tasks.filter(t => t.status === 'running' && t.kind === 'ask').length
  let noted = false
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
    if (st.paused) {
      if (t.note !== PAUSED_NOTE) { t.note = PAUSED_NOTE; noted = true }
      continue
    }
    let wait = ''
    if (running.length >= cfg.slots) wait = `Waiting for a free builder (${running.length} of ${cfg.slots} working)`
    // triage (an unassigned bug) uses only spare capacity: one at a time, so a builder is always free for the user's
    // own work, and never while a task of the user's waits for a slot
    else if (t.unassigned && running.some(r => r.unassigned)) wait = 'Waiting: one triage builder at a time, so a builder stays free for your tickets'
    else if (t.unassigned && queued.some(q => q !== t && q.kind !== 'ask' && !q.unassigned)) wait = 'Waiting: your own tasks go first'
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
  if (noted) changed()
  if (later) pumpTimer = setTimeout(pump, 60e3).unref() // the web server keeps the process alive, not this
}

function ticketBranch (key, info = {}) {
  const slug = String(info.summary || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 6).join('-')
  return `${/bug/i.test(info.type || '') ? 'bugfix' : 'feature'}/${key}${slug ? `-${slug}` : ''}`
}

// A ticket whose work seems to exist already does not start: it goes back to the user with what was found, before a
// worktree, a Jira move or a token is spent. "Start anyway" (start) goes past this, and so does investigating, which
// changes nothing; both tell the builder what was found. True when the task was held.
export async function holdIfBuilt (t, deps) {
  if (t.kind !== 'ticket' || !t.ticket || t.chatId) return false
  const auto = !!t.auto || !!t.unassigned
  const now = st.tickets.find(k => k.key === t.ticket)
  const f = await existing.findExisting(deps?.repo || repo, { key: t.ticket, status: now?.status || t.ticketInfo?.status, category: now?.statusCategory }, deps)
  if (f.unchecked.length) log(t, `Could not check for existing work in ${f.unchecked.join(' and ')}`)
  const lines = existing.describe(f, { auto })
  t.found = lines.length ? { lines, prs: f.prs.map(p => ({ id: p.id, url: p.url })), at: Date.now() } : undefined
  if (!lines.length || t.foundOk || t.mode === 'investigate') return false
  Object.assign(t, { status: 'offered', stopAsk: '', note: `Not started: this ticket may already be done. ${lines.join('. ')}.` })
  log(t, `Not started, work for it exists already: ${lines.join('; ')}`)
  notify({ title: `${t.ticket}: may already be done`, body: `${lines[0]}. Nothing was started. Start anyway, or Not now.`, url: '/#/tasks' })
  agent.hooks.emit('task_event', { text: `${t.ticket} was not started, because work for it exists already: ${lines.join('; ')}. The user decides whether to start it anyway.`, low: true })
  return true
}

async function launch (t) {
  t.status = 'running'
  t.held = false
  t.stopAsk = ''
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
    if (await holdIfBuilt(t)) { t.round--; changed(); pump(); return }
    t.firstStartedAt ||= Date.now() // for the daily report: start to first commit
    if (t.runKind === 'start' && t.kind === 'ticket' && t.mode !== 'investigate') autoMove(t) // a builder is on it: In Progress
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
      // its own new branch: someone (or the user, on another computer) may have pushed this ticket's fix while it was stopped
      else if (t.branch && !t.commits?.length) {
        const pushed = await git.pushedElsewhere(t.worktree, repo.remote, t.branch).catch(() => [])
        if (pushed.length) {
          catchUp = { pushed }
          log(t, `Work for this ticket was already pushed to ${t.branch}: ${pushed.join('; ')}`)
        }
      }
    }
    // "merge develop into this PR": Agent Hub's code merges it here; a builder only resolves the conflicts, if any
    if (t.mergeBase) {
      t.mergeBase = false
      const m = await mergeDevelop(t)
      if (!m.conflicts) { t.followUp = ''; changed(); return }
      t.mergeNote = mergeNote(t, m)
    }
    const first = !chat.started
    // a long conversation that went quiet: this round starts a new session from Agent Hub's summary (first stays
    // false, so the prompt is the follow-up one)
    if (t.runKind === 'comments') t.roundNow = { at: Date.now(), usd: chat.costUsd || 0, fresh: false }
    if (!first) await freshIfStale(chat.id, { newRound: t.runKind === 'comments' }).catch(e => log(t, `Could not start a new session, so it carries on in the old one: ${e.message}`))
    if (!first) log(t, t.runKind === 'comments' ? `Working on ${t.runComments.length} new comment(s)` : 'Working again')
    if (t.stopAsk) { // stopped while its worktree was being made: nothing was sent to the builder yet
      t.newComments = [...(t.runKind === 'comments' ? t.runComments : []), ...t.newComments]
      settleStop(t)
      changed()
      return
    }
    changed()
    agent.send(chat.id, [t.mergeNote, prompt(t, { first, catchUp })].filter(Boolean).join('\n\n'))
    t.followUp = ''
    t.mergeNote = ''
  } catch (e) {
    Object.assign(t, { status: 'failed', error: e.message })
    log(t, `Could not start: ${e.message}`)
    notify({ title: `Task could not start: ${t.title}`.slice(0, 60), body: e.message, url: '/#/tasks' })
  }
  changed()
}

// ---------- stopping builders ----------
// Two ways, both the user's. Stop on one task: it stays stopped, also when new review comments come in, until they
// start it again. Stop builders (all): running ones go back to the queue and nothing starts, whatever comes in (new
// tickets and comments wait in the queue), until Resume; kept over a restart. The answer agent is read-only and goes on.
function settleStop (t) {
  const how = t.stopAsk
  t.stopAsk = ''
  t.phase = ''
  if (how === 'pause') {
    const chat = agent.getChat(t.chatId)
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: 0, note: PAUSED_NOTE, followUp: chat?.started ? 'The user stopped all builders while you were working, and has resumed them now. Check where you got to (git status, git diff) and carry on with the task, then call report_result. Do not start again what already finished.' : t.followUp })
    log(t, 'Stopped with all builders; it carries on when you resume them')
  } else {
    Object.assign(t, { status: 'question', held: true, finishedAt: Date.now(), note: '' })
    log(t, 'You stopped it')
  }
}
function halt (t, how) {
  t.stopAsk = how
  let tries = 0
  const again = () => {
    if (t.stopAsk !== how || !busyChat(t)) return
    agent.stop(t.chatId)
    // a message sent while it worked starts another turn after the stop: that one is stopped too
    if (++tries < 10) setTimeout(again, 3000).unref()
  }
  again()
}
export function stopTask (id) {
  const t = must(id)
  if (t.status === 'running' || busyChat(t)) halt(t, 'hold')
  else if (t.status === 'queued') { t.stopAsk = 'hold'; settleStop(t) }
  else throw http(409, 'Nothing is running on this task')
  changed()
  pump()
  return view(t)
}
export function stopAll () {
  st.paused ||= { at: Date.now() }
  for (const t of st.tasks) if (t.kind !== 'ask' && (t.status === 'running' || busyChat(t)) && !t.stopAsk) halt(t, 'pause')
  pump()
  changed()
  return status()
}
export function resumeAll () {
  st.paused = null
  for (const t of st.tasks) if (t.note === PAUSED_NOTE) t.note = ''
  pump()
  changed()
  return status()
}

const LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|limit · resets|overloaded/i
const SAY = { ready: 'ready for you', question: 'has a question', blocked: 'is blocked' }

agent.hooks.on('turn_end', ({ chatId, ok, text: last, stopped }) => {
  const t = taskOfChat(chatId)
  if (!t) return
  if (!stopped) t.held = false // it worked again (the user wrote in its chat), so it is not on hold any more
  if (t.kind === 'ask') { t.stopAsk = ''; return askTurnEnd(t, { chatId, ok, last, stopped }) }
  const how = stopped && !/^Stopped: turn ran/.test(last || '') ? t.stopAsk || 'hold' : '' // the chat's own Stop is a hold too
  t.stopAsk = ''
  if (how === 'hold') t.held = true
  if (t.reported) {
    // a report this turn: queue runs and the user's own follow-ups alike
    t.reported = false
    const r = t.result
    t.status = r.status
    t.finishedAt = Date.now()
    endRound(t)
    t.error = ''
    const fixed = r.points.filter(p => p.verdict === 'fixed' || p.verdict === 'done').length
    const ask = r.points.filter(p => p.verdict === 'your-call').length
    log(t, `Report: ${r.status}${r.points.length ? ` · ${r.points.length} point(s), ${fixed} fixed or done${ask ? `, ${ask} your call` : ''}` : ''}${r.qa ? ` · QA ${r.qa.status}` : ''}`)
    if (t.youEarly && !t.you) cutScore(t, 'The score covers the builder\'s work up to this report: you wrote in the chat before it')
    notify({ title: `${t.title} ${SAY[r.status] || r.status}`.slice(0, 60), body: r.status === 'question' && r.question ? r.question : r.summary, chatId })
  } else if (t.status === 'running') {
    if (how) {
      t.stopAsk = how
      settleStop(t)
    } else if (stopped) {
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
  if (t.newComments?.length && t.status !== 'queued' && !t.held) Object.assign(t, { status: 'queued', queuedAt: Date.now() })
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
  if (t.held) log(t, 'You stopped this task, so they wait until you start it again')
  else if (!['running', 'queued'].includes(t.status)) Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: 0 })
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

function ticketTask (tk, { auto = false, autoWhy, mode = 'build', status = 'queued' } = {}) {
  return newTask({
    kind: 'ticket', ticket: tk.key, ticketTitle: tk.summary, ticketInfo: { summary: tk.summary, type: tk.type, priority: tk.priority, labels: tk.labels, status: tk.status },
    title: `${tk.key} ${tk.summary}`.slice(0, 80), mode, auto, status, ...(autoWhy ? { autoWhy } : {})
  })
}

// Why a ticket newly assigned to the user starts by itself: every one does while tasks.assigned is on (for the demo),
// else one labelled ai-ready. '' means it waits for Start.
export const startsBy = (tk, c = cfg) =>
  c.assigned ? 'assigned' : c.aiReady && (tk.labels || []).some(l => /^ai[-_ ]?ready$/i.test(l)) ? 'ai-ready' : ''

// Every few minutes: the user's open Jira tickets. One that was not assigned to them at the last check is offered
// (or started, when it is labelled ai-ready). The first check only learns what is there.
async function pollJira () {
  if (!cfg.enabled || !jira.hasToken() || !config.jira.accountId) return
  try {
    const fields = ['summary', 'status', 'priority', 'labels', 'issuetype', 'updated']
    const toTicket = i => ({
      key: i.key, summary: i.fields.summary, status: i.fields.status?.name, statusCategory: i.fields.status?.statusCategory?.key,
      priority: i.fields.priority?.name, labels: i.fields.labels || [], type: i.fields.issuetype?.name, updated: i.fields.updated, url: `${config.jira.site}/browse/${i.key}`
    })
    const issues = await jira.search(`assignee = "${config.jira.accountId}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`, fields, 50)
    st.tickets = issues.map(toTicket)
    // the ones finished lately, for the Done column of the tickets dashboard (board.js); a failure here is not a Jira outage
    const done = await jira.search(`assignee = "${config.jira.accountId}" AND statusCategory = Done AND updated >= -${DONE_DAYS}d ORDER BY updated DESC`, fields, 50).catch(() => null)
    if (done) st.doneTickets = done.map(toTicket)
    st.ticketsAt = Date.now()
    st.ticketsError = ''
    const first = !Array.isArray(st.seenTickets)
    const seen = new Set(st.seenTickets || [])
    for (const tk of st.tickets) {
      if (first || seen.has(tk.key)) continue
      if (st.tasks.some(t => t.ticket === tk.key && LIVE.includes(t.status))) continue
      if (openPrFor(tk.key)) continue // already in review: its comments come in through the PR
      const autoWhy = startsBy(tk)
      const auto = !!autoWhy
      const t = ticketTask(tk, { auto, autoWhy, status: auto ? 'queued' : 'offered' })
      log(t, autoWhy === 'assigned' ? 'Assigned to you: started by itself' : auto ? 'Assigned to you with the ai-ready label: started by itself' : 'Assigned to you: waiting for Start')
      notify({ title: `${tk.key} ${auto ? `${st.paused ? 'queued' : 'started'}${autoWhy === 'ai-ready' ? ' (ai-ready)' : ''}` : 'assigned to you'}`, body: `${tk.summary} · ${tk.priority || ''}${auto ? st.paused ? '. It waits: builders are stopped.' : '. A builder starts on it, unless it is built already.' : '. Start, investigate first, or not now.'}`, url: auto ? undefined : '/#/tasks', chatId: undefined })
      // the Brain fits it into the day's plan (a triage note, a place in the order) or says it can wait
      agent.hooks.emit('task_event', { text: `New ticket assigned to the user: ${tk.key} "${tk.summary}" · ${tk.type || 'issue'} · priority ${tk.priority || '-'}${tk.labels.length ? ` · labels ${tk.labels.join(', ')}` : ''} · ${tk.status}. ${auto ? `${autoWhy === 'assigned' ? 'New tickets start by themselves for now' : 'It is labelled ai-ready'}, so a task chat started on it by itself; do not propose it again.` : "It waits for the user's Start. If it belongs in today's plan, propose it (with a triage note) or say where it fits; if not, say it can wait."}` })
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
  const merged = !t.mergeCommit || t.mergeCommit.pushed
  if (committed && replied && pr && merged && ['ready', 'question', 'blocked'].includes(t.status)) { t.status = 'done'; t.doneAt = Date.now() }
}

// Merge develop into a task's branch (askToPr sets mergeBase; launch calls this in the worktree). No conflicts: the
// merge commit waits for Ship, with no builder. Conflicts: the builder resolves them (mergeNote), and Commit & push
// makes the merge commit.
async function mergeDevelop (t) {
  const key = ticketOf(t)
  const message = `chore: ${key ? `${key.toLowerCase()} ` : ''}merge ${repo.baseBranch} into ${t.branch}`
  const m = await git.mergeBase(t.worktree, repo.remote, repo.baseBranch, message)
  if (m.conflicts) {
    log(t, `Merged ${repo.remote}/${repo.baseBranch} (${m.behind} new commit(s)): ${m.conflicts.length} file(s) conflict, for the builder: ${m.conflicts.join(', ')}`)
    agent.postItem(t.chatId, `**Agent Hub** · Merged ${repo.remote}/${repo.baseBranch} into ${t.branch}: ${m.conflicts.length} file(s) conflict (${m.conflicts.join(', ')}). The builder resolves them; the merge commit waits for your Ship.`)
    return m
  }
  const summary = m.behind
    ? `Merged ${repo.remote}/${repo.baseBranch} into ${t.branch} with no conflicts (${m.behind} new commit(s)), as ${m.sha}. Ship pushes it.`
    : `${t.branch} already has everything on ${repo.remote}/${repo.baseBranch}: nothing to merge.`
  if (m.behind) t.mergeCommit = { sha: m.sha, message, at: Date.now() }
  t.result = { status: 'ready', summary, points: [], files: [], at: Date.now() }
  Object.assign(t, { status: 'ready', finishedAt: Date.now(), reportedAt: Date.now(), error: '' })
  log(t, summary)
  agent.postItem(t.chatId, `**Agent Hub** · ${summary}`)
  notify({ title: `${t.title} ${m.behind ? 'merged develop' : 'is up to date'}`.slice(0, 60), body: summary, chatId: t.chatId })
  return m
}
const mergeNote = (t, m) => `Agent Hub merged ${repo.remote}/${repo.baseBranch} into this branch (${m.behind} new commit(s)), and these files conflict: ${m.conflicts.join(', ')}.
The merge is still open. Resolve each conflict, keeping what both sides meant (what ${repo.baseBranch} moved or renamed stays where it went, with this branch's change on top), and remove every conflict marker. Do not commit, do not abort the merge, and do not merge or rebase again: Agent Hub makes the merge commit when the user taps Ship.
Then run the code-review skill on the files you resolved (give it their paths, not the whole merge) and the qa agent as in your instructions, and call report_result with files = exactly the conflicted files you resolved, and commitMessage like "chore: ${(ticketOf(t) || 'fm-0000').toLowerCase()} #time 15m merge ${repo.baseBranch}, <how you resolved the conflicts>".`

// Ship or "push it" with a clean merge of develop waiting: push the merge commit (nothing to commit)
async function pushMerge (id) {
  const t = must(id)
  ready(t)
  const m = t.mergeCommit
  if (!m || m.pushed) throw http(409, 'No merge is waiting to be pushed')
  t.acting = 'pushing the merge'
  changed()
  try {
    const local = await git.currentBranch(t.worktree)
    const out = await git.commitAndPush(repo, { path: t.worktree, branch: local, remoteBranch: t.branch, files: [], message: m.message, committed: m.sha })
    m.pushed = Date.now()
    ;(t.commits ||= []).push({ sha: m.sha, message: m.message, branch: t.branch, at: Date.now() })
    const line = `Pushed the merge of ${repo.baseBranch} (${m.sha}) to ${t.branch}${out.merged ? `, after bringing in ${out.merged} new commit(s) from ${repo.remote}/${t.branch}` : ''}`
    log(t, line)
    audit(t, 'Push the merge of develop', `${t.branch}: ${m.message}`)
    agent.noteForNextTurn(t.chatId, `Agent Hub merged ${repo.baseBranch} into this branch as ${m.sha} and the user had it pushed to ${t.branch}.`)
    maybeDone(t)
    return line
  } catch (e) {
    log(t, `Pushing the merge failed: ${e.message}`)
    throw http(502, e.message)
  } finally {
    t.acting = ''
    changed()
  }
}

export async function commitPush (id, { message, force = false } = {}) {
  const t = must(id)
  if (t.mergeCommit && !t.mergeCommit.pushed && !t.result?.files?.length) return pushMerge(id)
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
    // committed although code-review or QA had not passed: the user's call, kept for the task's scorecard
    if (!g.ok) {
      ;(t.gateOverrides ||= []).push({ at: Date.now(), why: g.why, sha: out.sha })
      log(t, `Committed past the gate: ${g.why}`)
    }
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
    autoMove(t) // the PR is up: Preview Testing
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
  if (t.mergeCommit && !t.mergeCommit.pushed && !r.files?.length) steps.push(() => pushMerge(id))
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
    // after a merge the ticket moves on by itself (Develop Testing)
    if (state === 'MERGED') autoMove(t)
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
// ---------- Jira changes Agent Hub makes by itself (the user's decision, 2026-12-11) ----------
// A task's ticket moves along the workflow as the task gets there (suggestMove: In Progress, Preview Testing, Develop
// Testing), and a builder whose work ends without a PR moves it on and logs the time (jira_move, jira_log_time). All of
// it with the user's own token, so it shows under their name, and only on the task's own ticket when it is assigned to
// them. Each change goes into the task's log, the audit log and a phone notification. tasks.jiraAuto: false turns it off.
let tokenOwner // who the Jira token belongs to, asked once: a change must not show under someone else's name
async function canChangeJira (t) {
  const key = ticketOf(t)
  if (!key) throw new Error('This task has no Jira ticket')
  if (!jira.hasToken()) throw new Error('No Jira token in .env')
  tokenOwner ||= jira.whoAmI().then(me => { if (!me.isConfigured) tokenOwner = null; return me }, e => { tokenOwner = null; throw e })
  const me = await tokenOwner
  if (!me.isConfigured) throw new Error(`The Jira token in .env belongs to ${me.name}, not you, so the change would show under their name`)
  const issue = await jira.getIssue(key, ['assignee', 'status'])
  if (issue.fields?.assignee?.accountId !== config.jira.accountId) throw new Error(`${key} is assigned to ${issue.fields?.assignee?.displayName || 'nobody'}, not you`)
  return { key, status: issue.fields?.status?.name || '' }
}
const autoAudit = (t, what, input) => append('audit.jsonl', { ts: Date.now(), chatId: t.chatId, tool: `${what} (Agent Hub, automatic)`, input: String(input).slice(0, 2000), decision: 'auto' })

async function moveTicket (t, m, from, key, why) {
  await jira.transition(key, m.id)
  ;(t.jiraMoves ||= []).push({ from, to: m.to, at: Date.now(), auto: true })
  const line = `Moved ${key} from ${from} to ${m.to} in Jira: ${why}`
  log(t, line)
  autoAudit(t, 'Move Jira ticket', `${key}: ${from} → ${m.to} (${why})`)
  notify({ title: `${key} moved to ${m.to}`, body: `${why}. Moved in Jira under your name.`, chatId: t.chatId })
  agent.hooks.emit('task_event', { text: `Agent Hub moved ${key} in Jira from ${from} to ${m.to}: ${why}.`, low: true })
  changed()
  return line
}

// The workflow move this task has reached, made without asking. Never throws: a failure is logged and notified,
// so the user can move it from the task card instead.
export async function autoMove (t) {
  if (cfg.jiraAuto === false || t.unassigned || !ticketOf(t) || !jira.hasToken()) return null
  try {
    const { key, status } = await canChangeJira(t)
    const m = suggestMove(t, status, await jira.transitions(key))
    return m ? await moveTicket(t, m, status, key, m.why) : null
  } catch (e) {
    log(t, `Jira move not made: ${e.message}`)
    notify({ title: `${ticketOf(t)}: not moved in Jira`, body: `${e.message}. Move it from the task card.`, chatId: t.chatId })
    changed()
    return null
  }
}

const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
// a builder's jira_move: its own ticket, to a status its workflow allows from where it is now
export async function builderMove (t, to, why) {
  const { key, status } = await canChangeJira(t)
  if (same(status, to)) return `${key} is already in ${status}.`
  const moves = await jira.transitions(key)
  const m = moves.find(x => same(x.to, to) || same(x.name, to))
  if (!m) throw new Error(`${key} is in ${status}, and its workflow allows only: ${moves.map(x => x.to).join(', ') || 'no moves'}. Pick one of those, or tell the user.`)
  return moveTicket(t, m, status, key, why?.trim() || 'the work on it is done')
}

// a builder's jira_log_time: once per piece of work, never for work a commit's #time already logs
export async function builderLogTime (t, { timeSpent, comment }) {
  const m = String(timeSpent || '').match(/^\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*$/i)
  const minutes = m ? (Number(m[1]) || 0) * 60 + (Number(m[2]) || 0) : 0
  if (!minutes) throw new Error('timeSpent must look like "1h 30m", "2h" or "45m"')
  if (minutes > 8 * 60) throw new Error('At most 8h in one log: split longer work by day, or tell the user')
  const committed = `${t.result?.commitMessage || ''} ${(t.commits || []).map(c => c.message).join(' ')}`
  if (/#time\b/i.test(committed)) throw new Error('This task\'s commit carries #time, which Jira logs by itself when it is pushed. Logging it here too would count the time twice.')
  const last = (t.worklogs || []).at(-1)
  if (last && Date.now() - last.at < 30 * 60e3) throw new Error(`${last.timeSpent} was logged on this task ${Math.max(1, Math.round((Date.now() - last.at) / 60e3))} min ago. Log again only for new work, later.`)
  const { key } = await canChangeJira(t)
  const spent = [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ')
  const url = await jira.addWorklog(key, spent, undefined, String(comment || '').trim().slice(0, 1000) || undefined)
  ;(t.worklogs ||= []).push({ timeSpent: spent, at: Date.now(), url })
  const line = `Logged ${spent} on ${key} in Jira under your name`
  log(t, line)
  autoAudit(t, 'Log time in Jira', `${key}: ${spent}${comment ? ` · ${comment}` : ''}`)
  notify({ title: `${key}: logged ${spent}`, body: `${String(comment || '').slice(0, 160)}${comment ? ' · ' : ''}Logged in Jira under your name.`, chatId: t.chatId })
  changed()
  return `${line}: ${url}`
}

// a builder's jira_comment: a poster agent (poster.js, Haiku) checks it, finds the people to mention, and posts it
// through publishComment, exactly as the builder wrote it (the user's decision, 2026-12-11: no tap)
export async function builderComment (t, { text: body, mention = [], why = '' }) {
  if (cfg.jiraComments === false) throw new Error('Posting Jira comments is turned off (tasks.jiraComments in config.json)')
  const names = [...new Set((mention || []).map(n => String(n).replace(/^@/, '').trim()).filter(Boolean))]
  const said = String(body || '').trim()
  poster.precheck(t, { text: said, mention: names }) // what the code would refuse anyway costs no session
  const { key } = await canChangeJira(t)
  const r = await poster.post({ repo: repo.name, key, text: said, mention: names, why, model: cfg.posterModel, publish: ms => publishComment(t, key, said, ms, why) })
  if (!r.posted) {
    log(t, `Jira comment not posted: ${r.why}`)
    changed()
    throw new Error(r.why)
  }
  return `Posted on ${key} as the user${r.mentions?.length ? `, mentioning ${r.mentions.join(', ')} (Jira notifies them)` : ''}: ${r.url}`
}
export async function publishComment (t, key, body, mentions, why) { // exported for tests
  await canChangeJira(t) // again, right before the write
  poster.precheck(t, { text: body, mention: mentions.map(m => m.as) })
  const r = await jira.addComment(key, jira.toAdf(body, mentions))
  const who = mentions.map(m => m.name)
  ;(t.jiraComments ||= []).push({ at: Date.now(), text: body, url: r.url, mentions: who })
  log(t, `Commented on ${key} in Jira${who.length ? `, mentioning ${who.join(', ')}` : ''}: ${why?.trim() || 'the builder\'s note'}`)
  autoAudit(t, 'Comment in Jira', `${key}: ${body}${who.length ? ` · mentions ${who.join(', ')}` : ''}`)
  notify({ title: `${key}: comment posted`, body: `${body.slice(0, 150)}${body.length > 150 ? '…' : ''} · under your name`, chatId: t.chatId })
  agent.hooks.emit('task_event', { text: `Agent Hub posted a Jira comment on ${key} for the builder${who.length ? `, mentioning ${who.join(', ')}` : ''}.`, low: true })
  changed()
  return r
}

const jiraWriteTools = chat => !jira.hasToken() || cfg.jiraAuto === false || taskOfChat(chat.id)?.unassigned ? [] : [
  ...(cfg.jiraComments === false ? [] : [tool('jira_comment', 'Post a comment on this task\'s own Jira ticket, as the user: it shows under their name. A poster agent checks it and posts it exactly as you wrote it. To mention someone so Jira notifies them, write @Name in the text (e.g. @Hanzla) and list the same name in mention. For notes to the team on the ticket (what was done, a question for the reporter), never for notes meant for the user.',
    { text: z.string().describe('the comment as it will appear: blank lines between paragraphs, "- " bullets, **bold**, `code`, links. SQL, code, a script or command output of more than one line always goes in a ``` fence on its own lines (```sql, ```js), which Jira shows as a code snippet; never paste it as plain text'), mention: z.array(z.string()).optional().describe('the names you wrote after @ in text, e.g. ["Hanzla"]'), why: z.string().describe('one line: why this comment goes on the ticket now') },
    async a => { const t = taskOfChat(chat.id); if (!t) return failed('This chat has no task'); try { return text(await builderComment(t, a)) } catch (e) { return failed(e.message) } })]),
  tool('jira_move', 'Move this task\'s own Jira ticket to another status of its workflow, as the user: it shows under their name. Use it when work that ends without a PR (a data change, a config, an investigation) is done: to the status the team expects next. Code tickets move by themselves (In Progress, Preview Testing when the PR is up, Develop Testing after the merge).',
    { to: z.string().describe('the status to move to, as Jira names it, e.g. "Staging Testing"'), why: z.string().describe('one short line: why it moves now') },
    async a => { const t = taskOfChat(chat.id); if (!t) return failed('This chat has no task'); try { return text(await builderMove(t, a.to, a.why)) } catch (e) { return failed(e.message) } }),
  tool('jira_log_time', 'Log the time this task took on its own Jira ticket, as the user: it shows under their name. Only for work without a commit (a data change, a config, an investigation), once, when it is done. A commit\'s #time is logged by Jira when it is pushed, so never log that here.',
    { timeSpent: z.string().describe('e.g. "1h 30m", "2h", "45m": the time the work took, at most 8h'), comment: z.string().describe('what was done, in one or two lines') },
    async a => { const t = taskOfChat(chat.id); if (!t) return failed('This chat has no task'); try { return text(await builderLogTime(t, a)) } catch (e) { return failed(e.message) } })
]

// The task's scorecard for its card (scorecard.js): read-only, from its record, the audit log, its chat's cost and its
// PR's comments on Bitbucket
// ---------- the score covers the builder's own work (scorecard.js withOwn) ----------
// The user's first message in a task's chat (index.js calls youWrote) marks where the builder's own work ends: from
// there on it follows their lead. The cut is taken then when the builder is idle and has reported; otherwise at the
// end of its next report's turn. youMessages counts what the user sent.
const hasReport = t => (t.log || []).some(l => /^Report: /.test(l.text || ''))
function cutScore (t, why) {
  t.you = {
    at: Date.now(),
    cost: Math.round((agent.getChat(t.chatId)?.costUsd || 0) * 100) / 100,
    reviewRounds: t.reviewRounds || 0,
    qaRuns: t.qaRuns || 0,
    qa: score.qaStatusOf(t),
    changedCode: !!(t.result?.files?.length || (t.commits || []).some(c => !c.outside))
  }
  delete t.youEarly
  log(t, why)
}
export function youWrote (chatId, text = '') {
  const t = taskOfChat(chatId)
  if (!t) return
  // in an answer chat: what the user said there, so the answer agent rewrites its reply to fit (askTurnEnd)
  if (t.kind === 'ask') {
    Object.assign(t, { followUpAt: Date.now(), followUpText: String(text).slice(0, 2000) })
    return changed()
  }
  t.youMessages = (t.youMessages || 0) + 1
  if (!t.you && !t.youEarly) {
    if (hasReport(t) && !busyChat(t)) cutScore(t, 'You wrote in the chat: the score covers the builder\'s work up to here')
    else t.youEarly = Date.now()
  }
  changed()
}

// Tasks from before the cut was kept (15 Dec 2026): found once, from the chat's session files (the user's own
// messages, with Agent Hub's prompts and notes left out) and the audit log (code-review and QA rounds and code changes,
// by the same phases the card shows). The cost before the cut is estimated from the session's token use.
export function typedByUser (raw) {
  const m = readMessage(raw)
  return !!m.text && !m.auto && !m.stopped
}
// a session's cost shared by token use: input, cache writes, cache reads and output, in Anthropic's price ratios
const tokenWeight = u => (u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0) + 0.1 * (u.cache_read_input_tokens || 0) + 5 * (u.output_tokens || 0)
const CALLED = new Set([undefined, 'read', 'ask-rule'])
// qaStarts: when each qa agent run began (its session file); the audit log keeps only the start of a long prompt, so
// it cannot tell a qa run from another agent
export function youFromHistory ({ log = [], messages = [], audit = [], usage = [], qaStarts = null, cost = 0 }) {
  if (!messages.length) return null
  const first = messages[0].at
  const reports = log.filter(l => /^Report: /.test(l.text || ''))
  const cutAt = reports.some(r => r.at <= first) ? first : reports.find(r => r.at > first)?.at
  if (!cutAt) return { youEarly: first, messages: messages.length }
  // the phases up to the cut, as setPhase counted them; a report ends a turn, and its phase with it
  const events = [
    ...audit.filter(e => e.ts <= cutAt && CALLED.has(e.decision)).map(e => ({ at: e.ts, tool: e.tool, input: e.input })),
    ...reports.filter(r => r.at <= cutAt).map(r => ({ at: r.at, report: true }))
  ].sort((a, b) => a.at - b.at)
  let phase = ''
  let reviewRounds = 0
  let qaRuns = 0
  let changedCode = false
  for (const e of events) {
    if (e.report) { phase = ''; continue }
    let input = e.input
    if (typeof input === 'string') { try { input = JSON.parse(input) } catch { input = { command: input } } }
    const p = phaseOf(e.tool, input || {})
    if (p === 'Changing code') changedCode = true
    if (!p || p === phase || (STICKY.has(phase) && !STICKY.has(p) && p !== 'Changing code')) continue
    if (p === 'code-review') reviewRounds++
    if (p === 'QA') qaRuns++
    phase = p
  }
  if (qaStarts) qaRuns = qaStarts.filter(at => at <= cutAt).length
  const verdicts = reports.filter(r => r.at <= cutAt).map(r => r.text.match(/· QA ([\w-]+)/)?.[1]).filter(Boolean)
  const qa = verdicts.filter(v => v !== 'not-run').at(-1) || (qaRuns ? 'unknown' : verdicts.at(-1) || '')
  const total = usage.reduce((n, u) => n + u.w, 0)
  const share = total ? usage.filter(u => u.at <= cutAt).reduce((n, u) => n + u.w, 0) / total : null
  return { you: { at: cutAt, cost: share == null ? null : Math.round(cost * share * 100) / 100, reviewRounds, qaRuns, qa, changedCode, estimated: true }, messages: messages.length }
}
export function sessionHistory (chat) {
  const dir = path.join(os.homedir(), '.claude', 'projects', String(chat.cwd || '').replace(/[^a-zA-Z0-9]/g, '-'))
  const messages = []
  const usage = []
  const qaStarts = []
  const seen = new Set()
  const read = (file, main) => {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { return }
    for (const line of text.split('\n')) {
      if (!line) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      const at = Date.parse(e.timestamp)
      if (!Number.isFinite(at)) continue
      if (e.type === 'assistant' && e.message?.usage) {
        const id = e.message.id || e.uuid
        if (!seen.has(id)) { seen.add(id); usage.push({ at, w: tokenWeight(e.message.usage) }) }
      } else if (main && e.type === 'user' && !e.isSidechain && !e.isMeta && !e.isCompactSummary) {
        const c = e.message?.content
        const said = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : ''
        if (typedByUser(said)) messages.push({ at, text: said })
      }
    }
  }
  for (const sid of new Set([...(chat.sessions || []), chat.sessionId || chat.id])) {
    read(path.join(dir, `${sid}.jsonl`), true)
    const sub = path.join(dir, sid, 'subagents')
    let names = []
    try { names = fs.readdirSync(sub) } catch {}
    for (const f of names.filter(n => n.endsWith('.jsonl'))) {
      read(path.join(sub, f), false)
      try {
        if (!/^qa$/i.test(JSON.parse(fs.readFileSync(path.join(sub, f.replace(/\.jsonl$/, '.meta.json')), 'utf8')).agentType || '')) continue
        const at = Date.parse(JSON.parse(fs.readFileSync(path.join(sub, f), 'utf8').split('\n')[0]).timestamp)
        if (Number.isFinite(at)) qaStarts.push(at)
      } catch {}
    }
  }
  messages.sort((a, b) => a.at - b.at)
  return { messages, usage, qaStarts }
}
function backfillYou () {
  const todo = st.tasks.filter(t => score.isBuilderTask(t) && t.chatId && !t.you && !t.youEarly && !t.youChecked)
  if (!todo.length) return
  const byChat = new Map()
  try {
    for (const line of fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').split('\n')) {
      let e
      try { e = line && JSON.parse(line) } catch { continue }
      if (!e?.chatId) continue
      if (!byChat.has(e.chatId)) byChat.set(e.chatId, [])
      byChat.get(e.chatId).push(e)
    }
  } catch {}
  for (const t of todo) {
    t.youChecked = 1
    const chat = agent.getChat(t.chatId)
    if (!chat) continue
    const { messages, usage, qaStarts } = sessionHistory(chat)
    const r = youFromHistory({ log: t.log, messages, audit: byChat.get(t.chatId) || [], usage, qaStarts, cost: chat.costUsd || 0 })
    if (!r) continue
    t.youMessages = r.messages
    // an edit is a code change only if the task changed code at all (a scratch script is not)
    if (r.you) t.you = { ...r.you, changedCode: r.you.changedCode && !!(t.result?.files?.length || (t.commits || []).some(c => !c.outside)) }
    else t.youEarly = r.youEarly
  }
  changed()
}

export const scorecard = id => score.forTask(must(id), { tasks: st.tasks, costOf: x => agent.getChat(x.chatId)?.costUsd || x.costUsd || 0, repo })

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
    if (t.found && mode !== 'investigate') t.foundOk = true // the user saw what exists and wants it built all the same
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), mode: mode || 'build', note: '' })
    log(t, mode === 'investigate' ? 'You asked to investigate first' : t.foundOk ? 'You tapped Start anyway' : 'You tapped Start')
  } else if (t.kind === 'ticket' && t.mode === 'investigate' && mode !== 'investigate' && t.chatId) {
    if (busyChat(t)) throw http(409, 'The builder is still working')
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), mode: 'build', followUp: 'The user tapped Start fixing. Fix it now as you proposed: build it, run the code-review skill and the qa agent as in your instructions, then call report_result. Do not commit.' })
    log(t, 'You tapped Start fixing')
  } else if (['failed', 'question', 'blocked'].includes(t.status)) {
    if (busyChat(t)) throw http(409, 'The builder is still working')
    Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: 0, held: false, followUp: t.held && t.followUp ? t.followUp : t.chatId && agent.getChat(t.chatId)?.started ? `Try again: carry on with the task from where it stopped, then call ${t.kind === 'ask' ? 'answer' : 'report_result'}.` : '' })
    log(t, 'You started it again')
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

// Clear all in the Inbox: these answered messages are closed with nothing sent. Only messages (never code work), only the
// ones the user saw listed, and one that is being worked on or sent right now stays.
export function clearReplies (ids) {
  let cleared = 0
  for (const id of ids) {
    const t = find(id)
    if (t?.kind !== 'ask' || t.ask.replySentAt || t.acting) continue
    try { complete(id); cleared++ } catch {}
  }
  return { cleared, left: ids.length - cleared }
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
// in an answer chat: "post it", "send it", "just post the msg" send the reply as it is on the card
COMMANDS.push({ act: ['reply'], ask: true, re: /^(ok\s+|okay\s+|yes\s+)?(please\s+)?(just\s+)?(post|send)(\s+(it|this|that|((the|my|this|that|your)\s+)?(msg|message|reply|draft|answer)))?(\s+to\s+(him|her|them))?(\s+now)?(\s+please)?[\s.!]*$/i })
// the same in Roman Urdu: "bhej do", "reply bhej do", "reply kar do", "jawab de do"
COMMANDS.push({ act: ['reply'], ask: true, re: /^((isko|usko|inko|unko|ye|yeh|isy|usy)\s+)?((reply|answer|jawab|msg|message)\s+)?(bhej\s*(do|den|dain|dein|dy|de)|(?<=(reply|answer|jawab|msg|message)\s+)(kar|kr|de|day|dy)\s*(do|den|dain|dein|dy))[\s.!]*$/i })
export const isSendReply = said => COMMANDS.some(x => x.act[0] === 'reply' && x.act.length === 1 && x.re.test(String(said).trim()))
export const parseCommand = said => COMMANDS.find(x => x.re.test(String(said).trim()) && !x.ask)?.act || null
export async function command (chatId, said) {
  const t = taskOfChat(chatId)
  if (!t) return false
  const c = COMMANDS.find(x => x.re.test(said.trim()) && (!x.ask || t.kind === 'ask'))
  if (!c) return false
  agent.postItem(chatId, said, 'user')
  const out = []
  try {
    for (const act of c.act) {
      if (act === 'commit') out.push(await commitPush(t.id, { force: /\banyway\b/i.test(said) }))
      if (act === 'reply') out.push(t.kind === 'ask' ? await sendAskReply(t.id) : await postReplies(t.id))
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

// A new round of review comments on a long chat does not wait for the hour (newRound), when the builder left notes.

export async function freshIfStale (chatId, { newRound = false } = {}) {
  const t = taskOfChat(chatId)
  const chat = agent.getChat(chatId)
  if (!t || t.kind === 'ask' || !chat?.started || !cfg.freshAfterMinutes || ['running', 'waiting'].includes(chat.status)) return false
  const { tokens, at } = agent.contextOf(chatId)
  const quiet = Date.now() - at
  const stale = at && quiet >= cfg.freshAfterMinutes * 60e3 && tokens >= cfg.freshAboveTokens
  const round = !stale && newRound && cfg.freshRoundAboveTokens && t.handover && t.result && tokens >= cfg.freshRoundAboveTokens
  if (!stale && !round) return false
  const { items, missing } = await agent.conversation(chatId).catch(() => ({ items: [], missing: 1 }))
  const said = usersWords(items)
  const last = clip(items.findLast(i => i.kind === 'text')?.text || chat.lastText || '', 1500)
  if (!await agent.freshSession(chatId)) return false
  agent.introForNextTurn(chatId, freshSummary(t, { tokens, quiet, said, last, missing, round }))
  if (t.roundNow) t.roundNow.fresh = true
  log(t, `New session: the old one had reached ${Math.round(tokens / 1000)}k tokens and ${round ? 'a new round of comments starts' : `was quiet for ${duration(quiet)}`}, so it goes on from Agent Hub's summary`)
  changed()
  return true
}

const duration = ms => ms < 2 * 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 2 * 864e5 ? `${Math.round(ms / 3600e3)} h` : `${Math.round(ms / 864e5)} days`

// The user's own messages, word for word and oldest first. A short one ("ok", "option 2") says nothing without what it
// answers, so the end of the message before it goes with it. In a very long chat the first one and the newest are kept.
const SAID_CHARS = 12_000
export function usersWords (items) {
  const answers = i => {
    const before = (i.text || '').length < 80 && items.slice(0, items.indexOf(i)).findLast(x => x.kind === 'text')?.text?.trim()
    return before ? ` (in answer to your: "${before.length > 350 ? '…' : ''}${before.slice(-350).replace(/\s+/g, ' ')}")` : ''
  }
  const all = items.filter(i => i.kind === 'user' && !i.auto && (i.text?.trim() || i.files?.length))
    .map(i => `${i.ts ? `[${new Date(i.ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}] ` : ''}${clip(i.text || '', 3000)}${i.files?.length ? ` (attached: ${i.files.join(', ')})` : ''}${answers(i)}`)
  const out = []
  let room = SAID_CHARS - (all[0]?.length || 0)
  for (const s of all.slice(1).reverse()) { if (room < s.length) break; room -= s.length; out.unshift(s) }
  const left = all.length - 1 - out.length
  return all.length ? [all[0], ...(left > 0 ? [`(${left} more messages here: find them with earlier_chat)`] : []), ...out] : []
}

// the builder's look back into the task's own chat
export async function earlierChat (chatId, words) {
  const want = String(words || '').toLowerCase().split(/\s+/).filter(Boolean)
  if (!want.length) return failed('Give one or two words to look for.')
  const { items, missing } = await agent.conversation(chatId)
  const hits = items.filter(i => !i.auto && want.every(w => (i.text || '').toLowerCase().includes(w)))
  const show = i => {
    const at = Math.max(0, i.text.toLowerCase().indexOf(want[0]) - 300)
    return `${new Date(i.ts).toLocaleString('en-GB')} ${i.kind === 'user' ? 'the user' : 'you'}: ${at ? '…' : ''}${clip(i.text.slice(at), 900)}`
  }
  return text(`${hits.length ? `${hits.length} message(s)${hits.length > 8 ? ', the newest 8' : ''}:\n\n${hits.slice(-8).map(show).join('\n\n')}` : 'Nothing found.'}${missing ? `\n\n${missing} earlier session(s) of this chat are not on this computer.` : ''}`)
}

// How a round of review comments went, for comparing the ones in a new session with the ones before (freshBaselineUsd)
function endRound (t) {
  const n = t.roundNow
  if (!n) return
  t.roundNow = undefined
  ;(t.rounds ||= []).push({ at: n.at, fresh: n.fresh, usd: Math.round(((agent.getChat(t.chatId)?.costUsd || 0) - n.usd) * 100) / 100 })
  const s = freshTrial(st.tasks)
  if (!n.fresh || st.freshTold || s.rounds < cfg.freshTrialRounds) return
  st.freshTold = Date.now()
  notify({ title: `Fresh chats: ${s.rounds} rounds measured`, body: `$${s.usd.toFixed(1)} a round on average, against $${cfg.freshBaselineUsd} before. Reviewers commented again after ${s.again} of them.`, url: '/#/tasks' })
  log(t, `Fresh chats after ${s.rounds} rounds: $${s.usd.toFixed(1)} a round on average, against $${cfg.freshBaselineUsd} before; reviewers commented again after ${s.again}`)
}
export function freshTrial (tasks) {
  const all = tasks.flatMap(t => (t.rounds || []).map((r, i) => ({ ...r, again: i < t.rounds.length - 1 }))).filter(r => r.fresh)
  return { rounds: all.length, usd: all.reduce((a, r) => a + r.usd, 0) / (all.length || 1), again: all.filter(r => r.again).length }
}

// What the new session starts from: the task, its last report, the builder's notes over all reports, what was settled,
// committed and posted, and everything the user said
export function freshSummary (t, { tokens = 0, quiet = 0, said = [], last = '', missing = 0, round = false } = {}) {
  const r = t.result || {}
  const key = ticketOf(t)
  const replies = r.replies || []
  return [
    `This task goes on in a new session. The earlier one had grown to about ${Math.round(tokens / 1000)}k tokens${round ? ' and a new round of review comments starts' : ` and was quiet for ${duration(quiet)}`}, so instead of the whole conversation you get this summary of Agent Hub's record. The worktree is the same: your changes and commits are all there (git status, git log, git diff). Start with the diff, then read only what the next step needs. What the user said below still holds. If something here is unclear, or you are about to undo a choice without knowing why it was made, look it up with earlier_chat first. Your instructions and the rules are unchanged.\n`,
    `Task: ${t.title}`,
    t.pr ? `PR #${t.pr}${t.prUrl ? ` (${t.prUrl})` : ''}, source branch ${t.branch}` : t.branch ? `Branch: ${t.branch}` : '',
    key ? `Ticket ${key} (${config.jira.site}/browse/${key}): read it with jira_issue if you need it` : '',
    t.mode === 'investigate' ? 'Mode: investigate only, no code change' : '',
    t.brief ? `Brief:\n${clip(t.brief, 1500)}` : '',
    r.status ? `Your last report (${r.status}${r.at ? `, ${new Date(r.at).toLocaleString('en-GB')}` : ''}): ${r.summary || ''}` : 'No report yet.',
    ...(r.points || []).map(p => `- [${p.verdict}] ${p.point}: ${clip(p.note, 600)}`),
    r.review ? `code-review: ${clip(r.review.summary, 300)}` : '',
    r.qa ? `QA ${r.qa.status}: ${clip(r.qa.summary, 300)}` : '',
    r.files?.length ? `Files in that report: ${r.files.join(', ')} (${r.committed ? `committed as ${r.committed}` : 'not committed yet'})` : '',
    t.commits?.length ? `Pushed by Agent Hub: ${t.commits.map(c => `${c.sha} "${clip(c.message, 120)}"`).join('; ')}` : '',
    replies.length ? `Reply drafts: ${replies.filter(x => x.postedAt).length} of ${replies.length} posted` : '',
    ...replies.filter(x => !x.postedAt).map(x => `- not posted yet${x.commentId ? `, to comment ${x.commentId}` : ''} (your next report must give it again): ${clip(x.text, 800)}`),
    r.commitMessage && !r.committed ? `Your proposed commit message: ${r.commitMessage}` : '',
    r.prDescription && !t.pr ? `Your proposed PR description:\n${clip(r.prDescription, 1500)}` : '',
    t.settled?.length ? `Settled in earlier rounds (do not take up again unless a new comment asks):\n${t.settled.map(p => `- [${p.verdict}] ${p.point}: ${p.note}`).join('\n')}` : '',
    ...Object.entries(NOTES).map(([k, name]) => t.handover?.[k]?.length ? `${name}:\n${t.handover[k].map(x => `- ${x.text}`).join('\n')}` : ''),
    t.handover?.open?.length ? `Still open:\n${t.handover.open.map(x => `- ${x}`).join('\n')}` : '',
    t.status === 'question' && r.question ? `Your open question to the user: ${clip(r.question, 500)}` : '',
    t.log?.length ? `Recent events: ${t.log.slice(-6).map(l => l.text).join(' · ')}` : '',
    last ? `Your last message in the chat (where it differs from the record above, such as what is committed or posted, the record is right):\n${last}` : '',
    said.length ? `Everything the user wrote in this chat, word for word, oldest first:\n${said.map(s => `> ${s.replace(/\n/g, '\n> ')}`).join('\n')}` : '',
    missing ? `${missing} earlier session(s) of this chat are not on this computer, so messages from them are missing here.` : ''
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
- Jira: jira_issue and jira_search, read-only. jira_attachments saves a ticket's attachments for you to Read.
- A message that is only a meeting link, an invite or a call: say in the answer what it is and what the thread says it is for, and that you cannot join or accept it. Draft a short reply that fits the thread (that they saw it, or asking when it is, if no time was given). Never say the user will attend: that is theirs to decide.
- The Google Chat thread: chat_thread, when the message refers to something said before it.
- A Jira comment that mentions the user (on their ticket or a teammate's): read the ticket first with jira_issue, with enough comments to follow the thread, and its attachments when they matter. A Google Chat message: read the thread with chat_thread when it follows on from earlier messages. Either way, say in asks what the person wants from the user: question (information, an explanation, a status, "how does X work"), issue (something broken or wrong: a bug, bad data, an error), feature (something new, or a change in how it works), or other (a decision or an answer to something the user asked, an approval, a review, an FYI, a task). A comment that only answers or decides ("let's go with option 1") is other, not a question. Put it in one line in request. For an issue, look for the cause read-only; for a feature, say where it would go and how big it looks. The reply goes back where they asked (a comment on the ticket, or the Chat thread), under the user's name: it never promises a fix, a merge or a date.
- You cannot change code, run the app or tests, write files or message anyone.
- Stay small: you have ${cfg.askMaxTurns} steps. Stop as soon as you can answer.
- Finish by calling answer, once. needsBuilder is true when the real answer needs a code change, needs the problem reproduced in the running app, or you are not confident. Then give builderWhy, builderMode and a brief for the builder: what you found and where (file:line, query results), and what is still unchecked, so it doesn't redo your work.
- The reply is in the user's voice: short, plain, specific and polite, with no mention of AI or an agent, and no file paths unless the person is a developer who would want them. Never promise a fix or a date; the user decides that. When a builder is needed, the reply can say the user is looking into it.
- Facts only. Say what you checked and what you did not.
- One of the user's open PRs (#6239, or its link): give its number in pr. When they ask the user to merge develop into it, or say it conflicts with develop or is behind it, set merge too, with needsBuilder true: Agent Hub merges develop in that PR's own worktree, and a builder resolves any conflicts. The reply may say the user will merge it, never that it is done.
- A person's messages close together come to you as one conversation, one line each: read them as one request and write one reply. When they are about separate things, cover each briefly in the same reply.
- When the user writes to you here after you answered (it is done now, change this, say that), call answer again with your whole updated answer, the reply rewritten to fit. Only what answer gives reaches the user's card; your chat text is sent nowhere. Set send to true only when their message asks you to send or post the reply now (in any language: "bhej do", "reply kar do"): Agent Hub then sends it for them. Never tell them it cannot be sent from here, and never say it was sent; Agent Hub says so.`

export const ASKS = { question: 'Question', issue: 'Issue', feature: 'Feature request', other: 'Other' }
const ANSWER = {
  asks: z.enum(Object.keys(ASKS)).optional().describe('what the person wants from the user (required for a Jira mention or a Google Chat message): question: they want information or an explanation; issue: something is broken or wrong; feature: something new or changed; other: a decision or an answer to the user, an approval, a review, an FYI, a task'),
  request: z.string().optional().describe('what they are asking for, in one line (required for a Jira mention or a Google Chat message)'),
  answer: z.string().describe('for the user: what you found, with evidence (file:line on develop, query results with the database, ticket links). A few short lines.'),
  confidence: z.enum(['high', 'medium', 'low']).describe('high: checked at the source; medium: likely, with one thing unchecked; low: a guess'),
  reply: z.string().optional().describe('the reply to the person who asked, in the user\'s voice; leave it out when there is nothing to tell them yet. SQL or code of more than one line goes in a ``` fence on its own lines (for a Jira reply with its language, ```sql), never as plain text'),
  needsBuilder: z.boolean().describe('true when the answer needs a code change, needs the problem reproduced in the running app, or you are not confident'),
  builderWhy: z.string().optional().describe('why a builder is needed, in one line'),
  builderMode: z.enum(['build', 'investigate']).optional().describe('build: a code change is needed and you know where; investigate: the cause still has to be found'),
  ticket: z.string().optional().describe('the Jira ticket this is about, if there is one (FM-1234)'),
  pr: z.number().int().optional().describe('the number of the user\'s open PR this is about, if there is one (6239)'),
  merge: z.boolean().optional().describe('true when what they ask is to bring develop into one of the user\'s PR branches: it conflicts with develop, or is behind it'),
  send: z.boolean().optional().describe('true only when the user wrote to you in this chat and their latest message asks you to send or post the reply now'),
  brief: z.string().optional().describe('for the builder: what you found and where, what to change or check next'),
  size: z.enum(['small', 'medium', 'large']).optional().describe('for a triaged bug, the fix: small (one area, a few files, the fix is plain), medium, or large (several areas, design or architecture work, a migration)'),
  clear: z.boolean().optional().describe('for a triaged bug: true when both what is wrong and what right looks like are clear from the ticket, with nothing to ask anyone')
}

// One of the user's open PRs (the PR watcher's list) that a question is about: the number the answer gave, else a
// "#6239" or PR link in the message or the answer, else the open PR of the ticket it named. null when none matches.
const MERGE_ASK = /\b(conflicts?|merge\s+(in\s+)?(origin\/)?develop|develop\s+in(to)?|rebase|behind\s+develop)\b/i
export function prOfAsk (t, a = {}, ticket = '') {
  const prs = load('prwatch.json', {}).prs || {}
  const said = `${t.ask?.text || ''}\n${a.request || ''}\n${a.answer || ''}`
  const ids = [a.pr, ...[...said.matchAll(/(?:#|pull-?requests\/|\bPR\s*#?\s*)(\d{3,6})\b/gi)].map(x => x[1])].map(Number).filter(Boolean)
  const id = ids.find(n => prs[n]) || (ticket && openPrFor(ticket, prs)?.id)
  const p = id && prs[id]
  return p ? { id: Number(id), title: p.title, branch: p.branch, url: p.url } : null
}

// the answer agent's answer tool (exported for tests)
export async function onAnswer (chat, a) {
  const t = taskOfChat(chat.id)
  if (!t || t.kind !== 'ask') return failed('This chat has no question any more; nothing was recorded.')
  if (a.needsBuilder && !a.builderWhy?.trim()) return failed('Say in builderWhy why a builder is needed, then call answer again.')
  if (t.ask.triage && (!a.size || typeof a.clear !== 'boolean')) return failed('This is a triaged bug: say in size how big the fix is (small, medium or large) and in clear whether what is wrong and what right looks like are both clear, then call answer again.')
  if ((t.ask.jira || t.ask.space) && (!a.asks || !a.request?.trim())) return failed(`This came from ${t.ask.jira ? 'a Jira mention' : 'Google Chat'}: say in asks whether it is a question, an issue, a feature or other, and in request what they ask for in one line, then call answer again.`)
  const ticket = String(a.ticket || t.ask.jira?.key || '').toUpperCase().match(TICKET_RE)?.[1] || ''
  const pr = prOfAsk(t, a, ticket)
  t.result = { ...a, ticket, pr, merge: !!pr && (a.merge ?? MERGE_ASK.test(t.ask.text || '')), at: Date.now() }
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
// From a Jira comment that mentions the user (fromMention): jira = { key, commentId, summary, status, type, priority,
// assignee, yours, fromId }.
export function ask ({ text: said, question = '', from = '', space = '', message = '', thread = '', dm = false, spaceName = '', url = '', at = '', jira: onJira = null, gist = '', triage: bug = null, hold = 0 } = {}) {
  const body = String(said || '').trim()
  if (!body) throw http(400, 'There is no question')
  if (message) {
    const same = st.tasks.find(t => hasMessage(t, message))
    if (same) return view(same)
  }
  const who = from || (space || onJira ? 'Someone' : 'You')
  const title = bug ? `Triage ${onJira.key}: ${clip(onJira.summary || body, 60)}` : onJira ? `${who} on ${onJira.key}: ${clip(gist || body, 60)}` : `${who === 'You' ? 'Your question' : who}: ${clip(body, 70)}`
  const t = newTask({ kind: 'ask', status: 'queued', title: title.slice(0, 90), ask: { text: body.slice(0, 4000), question, from: who, space, message, thread, dm, spaceName, url, at, ...(onJira ? { jira: onJira } : {}), ...(bug ? { triage: bug } : {}) }, ...(bug ? { planOrder: 900 } : {}), ...(hold ? { notBefore: Date.now() + hold, note: HOLD_NOTE } : {}) })
  log(t, bug ? `Picked up to triage: an unassigned ${onJira.type || 'bug'}${bug.isNew ? ', new' : ' from the backlog'}, ${onJira.priority || 'no'} priority` : onJira ? `${who} mentioned you in a comment on ${onJira.key} in Jira` : space ? `Asked by ${who} in Google Chat` : 'You asked it here')
  changed()
  pump()
  return view(t)
}

// A Jira comment that mentions the user (mentions.js): the answer agent works out what they ask for and answers it.
// A builder already on that ticket hears it too.
export function fromMention (m) {
  if (cfg.jiraMentions === false) return null
  const t = ask({
    text: m.text || '(the comment only mentions you)', gist: m.gist, from: m.from, url: m.url, at: m.at, message: `jira:${m.commentId}`,
    jira: { key: m.key, commentId: m.commentId, summary: m.summary, status: m.status, type: m.type, priority: m.priority, assignee: m.assignee, yours: !!m.yours, fromId: m.fromId }
  })
  notify({ title: `${m.from} mentioned you on ${m.key}`.slice(0, 60), body: `${clip(m.gist || m.text, 150)} · Agent Hub is working out what they need.` })
  const live = st.tasks.find(x => x.kind !== 'ask' && ticketOf(x) === m.key && LIVE.includes(x.status) && x.chatId && agent.getChat(x.chatId))
  if (live) agent.noteForNextTurn(live.chatId, `${m.from} mentioned the user in a Jira comment on ${m.key}: "${clip(m.text, 600)}" (${m.url}). The answer agent is looking at it; if it is about your work, take it into account.`)
  agent.hooks.emit('task_event', { text: `${m.from} mentioned the user in a Jira comment on ${m.key} (${m.yours ? "the user's ticket" : `assigned to ${m.assignee || 'nobody'}`}): "${clip(m.text, 300)}". The answer agent is working out what they ask for; do not start another task for it.`, low: true })
  return t
}
// A Google Chat DM or @mention (brain/index.js scoutGoogle, every few minutes, all the time): straight to the answer
// agent, which says what they want and drafts the reply; the Brain only hears of it, as news it can plan around.
// A bare acknowledgement goes nowhere (chatter).
const ACK_WORDS = new Set(('ok okay okie okk k kk thanks thank you thx ty tysm thnx done noted sure got it on will do great nice cool perfect ' +
  'np no problem welcome youre ur ji jee g haan han hn theek thik hai h acha achha accha bhai bro sir alright right yes yeah yep yup nope ' +
  'hello hi hey salam assalam o alaikum aoa good morning night evening bye see ya later lol haha hehe').split(' '))
export function chatter (text) {
  const raw = String(text || '')
  if (raw.includes('?')) return false
  const words = raw.toLowerCase().replace(/[\p{Extended_Pictographic}\p{P}\p{S}]+/gu, ' ').trim().split(/\s+/).filter(Boolean)
  return words.length <= 6 && words.every(w => ACK_WORDS.has(w.replace(/'/g, '')))
}
// People send one thought as several messages, and in a DM Google Chat gives every message its own thread. A message
// joins the open question of the same person in the same DM (or the same thread of a space) when it comes within
// chatGroupMinutes of their last one; after the reply was sent, or a builder took it over, it is a new question.
const HOLD_NOTE = 'Waiting a moment for more messages'
const msgTime = at => Date.parse(at) || Date.now()
const sameConversation = (t, m) => {
  const a = t.ask
  return !!(cfg.chatGroupMinutes && a?.space && a.space === m.space && a.from === (m.from || 'Someone') && !!a.dm === !!m.dm &&
    (m.dm || (a.thread && a.thread === m.thread)) && Math.abs(msgTime(m.at) - msgTime(a.lastAt || a.at)) <= cfg.chatGroupMinutes * 60e3)
}
const canJoin = t => t.kind === 'ask' && ['queued', 'running', 'ready', 'failed'].includes(t.status) && !t.ask.replySentAt && !t.builderTaskId && !t.acting
const hasMessage = (t, message) => t.kind === 'ask' && (t.ask?.message === message || !!t.ask?.messages?.includes(message))
// add a message to a question's text; false when that would make it too long
function addMessage (t, m) {
  const a = t.ask
  const joined = `${a.text}\n${String(m.text || '').trim().slice(0, 4000)}`
  if (joined.length > 12_000) return false
  a.messages = [...(a.messages || [a.message]), ...(m.messages || [m.message])]
  Object.assign(a, { text: joined, lastAt: m.lastAt || m.at || new Date().toISOString() })
  if (!t.chatId) t.title = `${a.from}: ${clip(joined, 70)}`.slice(0, 90)
  return true
}
// the answer has to be worked out again with the messages that came after it started (ask.unheard, sent by launchAsk)
function requeueUnheard (t) {
  // followUpText cleared: an earlier "send it" of the user's was about the old reply, not the one now being written
  Object.assign(t, { status: 'queued', queuedAt: Date.now(), notBefore: Date.now() + cfg.chatHoldSeconds * 1000, note: HOLD_NOTE, error: '', reported: false, followUpText: '', phase: '' })
  log(t, `${t.ask.from} wrote more: the answer is being updated`)
}
function joinChat (t, m) {
  if (!addMessage(t, m)) return false
  log(t, `${t.ask.from} wrote again: "${clip(m.text, 100)}"`)
  // before its first run the whole text goes in the first prompt; after that the agent hears what is new
  if (t.chatId || t.status === 'running') (t.ask.unheard ||= []).push(String(m.text || '').trim().slice(0, 4000))
  // a turn under way is let finish: askTurnEnd then puts it back in the queue
  if (t.status !== 'queued' && t.status !== 'running' && !busyChat(t)) requeueUnheard(t)
  return true
}
// At start-up: queued messages from before they were grouped, not looked at yet, join the first of their conversation
export function joinQueued () {
  const firsts = []
  const waiting = st.tasks.filter(t => t.status === 'queued' && t.kind === 'ask' && t.ask?.space && !t.chatId).sort((a, b) => msgTime(a.ask.at) - msgTime(b.ask.at))
  for (const t of waiting) {
    const first = firsts.find(x => sameConversation(x, t.ask))
    if (!first || !addMessage(first, t.ask)) { firsts.push(t); continue }
    Object.assign(t, { status: 'closed', note: '' })
    log(t, `Part of the same conversation: answered in "${first.title}"`)
  }
}
export function fromChat (m) {
  if (cfg.chatQuestions === false || chatter(m.text)) return null
  const had = m.message && st.tasks.find(x => hasMessage(x, m.message))
  if (had) return view(had) // read again: it already has its task, and the Brain already heard of it
  const open = st.tasks.find(x => canJoin(x) && sameConversation(x, m))
  if (open && joinChat(open, m)) {
    agent.hooks.emit('task_event', { text: `${open.ask.from} wrote again in the same Google Chat conversation: "${clip(m.text, 300)}". The answer agent has it with their earlier messages (${open.id}); do not start another task for it.`, low: true })
    changed()
    pump()
    return view(open)
  }
  const t = ask({ hold: cfg.chatHoldSeconds * 1000, text: m.text, from: m.from || 'Someone', space: m.space, message: m.message, thread: m.thread, dm: !!m.dm, spaceName: m.spaceName, url: m.url, at: m.at })
  agent.hooks.emit('task_event', { text: `${t.ask.from} wrote to the user in Google Chat (${t.ask.dm ? 'a DM' : t.ask.spaceName || 'a space'}): "${clip(m.text, 300)}". The answer agent has it (${t.id}): it works out what they want and drafts the reply, which the user sends from the task card. Do not call answer_question or draft a reply for it; plan around it only if it changes the day.`, low: true })
  return t
}
// ---------- triage of unassigned bugs (triage.js; the user's decision, 2026-12-13) ----------
// The answer agent reads each bug and says what it is, where it lives and how big it is. A new bug it calls small and
// clear gets a builder by itself (at most triage.autoStartPerDay a day); the rest wait for the user's Start builder.
// The tickets stay unassigned: no Jira move, time log or comment from Agent Hub on them (task.unassigned).
const triageCfg = () => ({ ...triage.DEFAULTS, ...(cfg.triage || {}) })
export function fromTriage (bug) {
  if (st.tasks.some(x => LIVE.includes(x.status) && (x.ask?.jira?.key === bug.key || ticketOf(x) === bug.key))) return null
  return ask({
    text: `${bug.key} ${bug.summary}`, from: 'Triage', url: bug.url, at: bug.created, message: `triage:${bug.key}`,
    jira: { key: bug.key, summary: bug.summary, status: bug.status, type: bug.type, priority: bug.priority, assignee: '', yours: false },
    triage: { isNew: bug.isNew, reporter: bug.reporter, labels: bug.labels }
  })
}
// a builder by itself: a new bug the answer agent calls small and clear, a fix it is fairly sure of, within the day's budget
export const autoStartable = (t, r) => !!(t.ask?.triage?.isNew && r?.asks === 'issue' && r.size === 'small' && r.clear === true && r.needsBuilder && r.confidence !== 'low')
async function maybeAutoStart (t) {
  const r = t.result
  if (t.autoTried || !autoStartable(t, r)) return
  t.autoTried = true
  if (!triage.takeAutoStart(triageCfg())) { log(t, `Small and clear, but today's ${triageCfg().autoStartPerDay} builders started by themselves are used up: tap Start builder`); return changed() }
  try {
    await askToBuilder(t.id, { ticket: t.ask.jira.key, mode: r.builderMode || 'build', auto: true })
    notify({ title: `${t.ask.jira.key}: a builder started`.slice(0, 60), body: `A small, clear bug from triage: ${clip(r.request || t.ask.jira.summary, 140)}. The ticket stays unassigned.`, chatId: t.chatId })
  } catch (e) { log(t, `Could not start a builder by itself: ${e.message}`); changed() }
}
export const triageStatus = () => triage.status()
export const checkTriageNow = () => triage.check({ cfg: triageCfg(), onBug: fromTriage })
// which model reviewed this round, and why: on the task's log and its scorecard
agent.hooks.on('reviewer_model', ({ chatId, model, why }) => {
  const t = taskOfChat(chatId)
  if (!t) return
  ;(t.reviewers ||= []).push({ at: Date.now(), model, why })
  log(t, `code-review by ${/opus/i.test(model) ? 'Opus' : /haiku/i.test(model) ? 'Haiku' : 'Sonnet'}: ${why}`)
  changed()
})
export const mentionStatus = () => mentions.status()
export const checkMentionsNow = () => mentions.check({ onMention: fromMention })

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
    const more = t.ask.unheard || []
    t.ask.unheard = []
    agent.send(chat.id, chat.started && more.length
      ? [t.followUp, `${t.ask.from} wrote more in the same Google Chat conversation:\n\n"""\n${more.join('\n')}\n"""\n\nTake it together with their earlier messages, then call answer again with your whole updated answer and one reply that covers all of it. Leave send out: the user has not seen this reply.`].filter(Boolean).join('\n\n')
      : t.followUp || askPrompt(t, sha))
    t.followUp = ''
  } catch (e) {
    Object.assign(t, { status: 'failed', error: e.message })
    log(t, `Could not start: ${e.message}`)
  }
  changed()
}

function askPrompt (t, sha) {
  const a = t.ask
  if (a.triage) {
    const j = a.jira
    return `Triage this unassigned ${j.type || 'bug'}: nobody asked, Agent Hub picked it up so the user may fix it. ${j.key} "${j.summary}" (${[j.status, j.priority && `${j.priority} priority`, a.triage.reporter && `reported by ${a.triage.reporter}`].filter(Boolean).join(', ')}) · ${a.url}

This folder is ${repo.remote}/${repo.baseBranch} at ${sha || 'its latest commit'}, read-only. Read ${j.key} with jira_issue and its attachments, find where in the code it lives, check the data when it helps, then call answer: asks (usually issue), request (what is wrong, in one line), size and clear, and for a builder a brief with the files and the fix. No reply is needed; if you write one, it is a short comment for the ticket that the user may post.`
  }
  if (a.jira) {
    const j = a.jira
    return `${a.from} mentioned the user in a Jira comment on ${j.key} "${j.summary}" (${[j.type, j.status, j.priority && `${j.priority} priority`].filter(Boolean).join(', ')}; ${j.yours ? 'assigned to the user' : `assigned to ${j.assignee || 'nobody'}`})${a.at ? `, ${new Date(a.at).toLocaleString('en-GB')}` : ''} · ${a.url}:

"""
${a.text}
"""

This folder is ${repo.remote}/${repo.baseBranch} at ${sha || 'its latest commit'}, read-only. Read ${j.key} with jira_issue first (the comment may follow earlier ones), work out what ${a.from} wants from the user (asks and request), look into it, then call answer. The reply goes to ${a.from} as a comment on ${j.key}.`
  }
  const who = a.from === 'You' ? 'The user asks' : `${a.from} asked the user ${a.dm ? 'in a direct message on Google Chat' : `in ${a.spaceName || 'a space'} on Google Chat`}`
  return `${who}${a.at ? ` (${new Date(a.at).toLocaleString('en-GB')})` : ''}${a.url ? ` · ${a.url}` : ''}:

"""
${a.text}
"""
${a.question ? `\nThe Brain's reading of it: ${a.question}\n` : ''}
This folder is ${repo.remote}/${repo.baseBranch} at ${sha || 'its latest commit'}, read-only.${a.space ? ' If the message refers to something said earlier, read the thread with chat_thread first.' : ' The user asked this here themselves, so there is no one to reply to: leave reply out.'} Answer it, then call answer.`
}

// the user's words that allow a reply to go out (the answer agent must also set send); Roman Urdu too: "bhej do",
// "reply kar do", "jawab de do"
const SEND_WORDS = /\b(post|send|bhej\w*|(reply|respond|answer)\s+(to\s+)?(him|her|them)|(reply|answer|jawab|msg|message)\s+(kar|kr|de|day|dy)\s*(do|den|dain|dein|dena|dy|de|day))\b/i
function askTurnEnd (t, { chatId, ok, last, stopped }) {
  // the person wrote more while this turn ran: work it out again with all of it, before the user is told or a reply goes
  if (t.ask.unheard?.length && !t.ask.replySentAt && (t.status === 'ready' || (t.status === 'running' && ok && !stopped))) {
    if (t.result?.send && SEND_WORDS.test(t.followUpText || '')) agent.postItem(chatId, `**Agent Hub** · Not sent: ${t.ask.from} wrote more in the meantime, so the reply is being updated. Say send again when it is ready.`)
    requeueUnheard(t)
    changed()
    return pump()
  }
  const setAnswer = r => { t.result = { confidence: 'low', needsBuilder: false, ...r, at: Date.now() }; t.reportedAt = Date.now() }
  // the user wrote in this chat after the answer, and the turn ended with no new answer: once, ask for one, so the
  // reply on the card fits what they said
  const toldNothing = t.followUpAt && (t.result?.at || 0) < t.followUpAt
  if (!t.reported && toldNothing && ok && !stopped && t.followUpReminded !== t.followUpAt && !t.ask.replySentAt) {
    t.followUpReminded = t.followUpAt
    try { agent.send(chatId, 'The user wrote to you after your answer, and you did not call answer again. Call answer now with your whole updated answer, the reply rewritten to fit what they said: only what answer gives reaches their card.') } catch {}
    return changed()
  }
  // their message asked to send the reply ("post it") and the new answer agrees: Agent Hub sends it, as on a tap
  const sendNow = t.reported && t.result?.send && t.followUpAt && t.result.at >= t.followUpAt && SEND_WORDS.test(t.followUpText || '') && t.result.reply && !t.ask.replySentAt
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
    notify({
      title: (t.ask.triage ? `Triage ${t.ask.jira.key}: ${r.size || ''} ${(ASKS[r.asks] || 'bug').toLowerCase()}`.replace(/\s+/g, ' ') : t.ask.jira ? `${ASKS[r.asks] || 'Mention'} from ${t.ask.from} on ${t.ask.jira.key}` : t.ask.space ? `${ASKS[r.asks] || 'Message'} from ${t.ask.from} in Chat` : 'Answer ready: your question').slice(0, 60),
      body: `${(t.ask.jira || t.ask.space) && r.request ? `${r.request} · ` : ''}${r.needsBuilder ? `Needs a builder: ${r.builderWhy}` : r.answer}`,
      chatId
    })
    agent.hooks.emit('task_event', { text: `The answer agent answered ${t.ask.from === 'You' ? "the user's own question" : `${t.ask.from}'s question`} "${clip(t.ask.text, 160)}": ${clip(r.answer, 300)}${r.needsBuilder ? ` It says a builder is needed: ${r.builderWhy}.` : ''} Its reply waits on the task card for the user's Send; do not draft another.`, low: true })
    if (t.ask.triage) maybeAutoStart(t)
  }
  if (t.status !== 'running') t.phase = ''
  changed()
  pump()
  if (sendNow) {
    sendAskReply(t.id).then(
      line => agent.postItem(chatId, `**Agent Hub** · ${line}, as you asked: "${clip(t.ask.replySent, 300)}"`),
      e => agent.postItem(chatId, `**Agent Hub** · Not sent: ${e.message}. Tap Send reply on the card.`, 'error'))
  }
}

// Send the reply to the person who asked, in Google Chat: only from the user's tap. text: the user's edit.
export async function sendAskReply (id, { text: edited } = {}) {
  const t = must(id)
  if (t.kind !== 'ask') throw http(409, 'This task is not a question')
  const j = t.ask.jira
  if (!t.ask.space && !j) throw http(409, 'This question was not asked in Google Chat or Jira; copy the reply instead')
  if (t.ask.replySentAt) throw http(409, `The reply was already sent to ${t.ask.from}`)
  if (t.status === 'queued' && t.ask.unheard?.length) throw http(409, `${t.ask.from} wrote more, so the reply is being updated first`)
  if (busyChat(t) || t.status === 'running') throw http(409, 'The answer agent is still working')
  if (t.acting) throw http(409, `Already busy: ${t.acting}`)
  let body = String(edited ?? t.result?.reply ?? '').trim()
  if (!body) throw http(400, 'There is no reply to send')
  // on Jira the reply mentions the person who asked (a real mention, which notifies them), unless it already does
  const them = j?.fromId ? [{ as: t.ask.from, accountId: j.fromId, name: t.ask.from }] : []
  if (j && them.length && !new RegExp(`@${t.ask.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i').test(body)) body = `@${t.ask.from} ${body}`
  t.acting = 'sending the reply'
  changed()
  let url = ''
  try {
    if (j) {
      const me = await jira.whoAmI()
      if (!me.isConfigured) throw new Error(`the Jira token in .env belongs to ${me.name}, not you`)
      url = (await jira.addComment(j.key, jira.toAdf(body, them))).url
    } else {
      const g = await import('../mcp/gchat.js')
      await g.replyTo(t.ask.space, t.ask.dm ? '' : t.ask.thread, body)
    }
  } catch (e) {
    log(t, `Sending the reply failed: ${e.message}`)
    throw http(502, `Not sent: ${e.message}`)
  } finally {
    t.acting = ''
    changed()
  }
  Object.assign(t.ask, { replySentAt: Date.now(), replySent: body, ...(url ? { replyUrl: url } : {}) })
  const line = t.ask.triage ? `Commented on ${j.key} in Jira` : j ? `Replied to ${t.ask.from} on ${j.key} in Jira` : `Sent the reply to ${t.ask.from} in Google Chat`
  log(t, line)
  audit(t, j ? 'Reply in Jira' : 'Send Google Chat reply', j ? `${j.key}, to ${t.ask.from}: ${body}` : `${t.ask.from} (${t.ask.spaceName || t.ask.space}): ${body}`)
  if (!t.result?.needsBuilder || t.builderTaskId) Object.assign(t, { status: 'done', doneAt: Date.now() })
  if (t.chatId && agent.getChat(t.chatId)) agent.noteForNextTurn(t.chatId, `the user sent this reply to ${t.ask.from}: "${clip(body, 400)}".`)
  agent.hooks.emit('task_event', { text: `The user sent ${t.ask.from} the reply to their question ${j ? `on ${j.key} in Jira` : 'in Google Chat'}.`, low: true })
  changed()
  return line
}

// Start builder: a ticket task (a builder's commits and PR go under a ticket) whose brief is what the answer agent
// found. ticket: the user's choice, else the one the answer named. mode: build or investigate, else the answer's.
export async function askToBuilder (id, { ticket, mode, pr, auto = false } = {}) {
  const t = must(id)
  if (t.kind !== 'ask') throw http(409, 'This task is not a question')
  if (busyChat(t) || t.status === 'running') throw http(409, 'The answer agent is still working')
  const had = t.builderTaskId && find(t.builderTaskId)
  if (had && LIVE.includes(had.status)) throw http(409, `A builder is already on it: "${had.title}"`)
  const r = t.result || {}
  // about one of the user's open PRs: the work goes on that PR's own branch, not a new one
  const prId = Number(pr) || (!ticket && r.pr?.id) || 0
  if (prId) return askToPr(t, prId, mode || r.builderMode || 'build')
  const key = String(ticket || r.ticket || '').trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) throw http(400, 'Which Jira ticket is this work for (FM-1234)? A builder\'s commits and PR go under a ticket.')
  const how = mode || r.builderMode || 'build'
  const brief = [
    `${t.ask.triage ? `Agent Hub triaged this unassigned ${t.ask.jira.type || 'bug'} (${t.ask.url}); the ticket stays unassigned, so do not move it, log time on it or comment on it` : t.ask.from === 'You' ? 'The user asked' : t.ask.jira ? `${t.ask.from} mentioned the user in a Jira comment on ${t.ask.jira.key} (${t.ask.url})` : `${t.ask.from} asked the user in Google Chat`}: "${clip(t.ask.text, 800)}"`,
    r.asks && `What they ask for: ${ASKS[r.asks]}${r.request ? `: ${r.request}` : ''}`,
    `The answer agent found (${r.confidence || 'low'} confidence): ${r.answer || 'nothing yet'}`,
    r.brief && `Its brief for you: ${r.brief}`,
    r.builderWhy && `Why a builder: ${r.builderWhy}`
  ].filter(Boolean).join('\n')
  const open = st.tasks.find(x => x.ticket === key && LIVE.includes(x.status))
  let b
  if (open && (['running', 'queued'].includes(open.status) || busyChat(open))) throw http(409, `${key} already has a builder on it: "${open.title}". Tell it in that chat.`)
  if (open && open.status !== 'offered') {
    // a ticket task that finished (or waits): it opens again in its own chat, with the question as what to do next
    Object.assign(open, { status: 'queued', queuedAt: Date.now(), notBefore: 0, mode: how, fromAsk: t.id, followUp: `${brief}\n\nDo what they ask, then run the code-review skill and the qa agent as in your instructions, then call report_result. Do not commit.` })
    log(open, `From a question${t.ask.from === 'You' ? '' : ` by ${t.ask.from}`}: you tapped Start builder, so it opens again here`)
    b = open
  } else if (open) {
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
    Object.assign(b, { brief, briefFrom: 'ask', fromAsk: t.id, ...(t.ask.triage ? { unassigned: true, planOrder: 900 } : {}) })
    log(b, t.ask.triage ? `From triage: ${auto ? 'a small, clear new bug, started by itself' : 'you tapped Start builder'}` : `From a question${t.ask.from === 'You' ? '' : ` by ${t.ask.from}`}: you tapped Start builder`)
  }
  t.builderTaskId = b.id
  const line = `A builder ${how === 'investigate' ? 'investigates' : 'works on'} ${key}, starting from the answer`
  log(t, line)
  if (!r.reply || !(t.ask.space || t.ask.jira) || t.ask.replySentAt) Object.assign(t, { status: 'done', doneAt: Date.now() })
  changed()
  pump()
  return line
}

// Start builder for a question about one of the user's open PRs: that PR's own task opens again in its chat and
// worktree (or a new task on the PR's branch, when it has none). For "merge develop in", Agent Hub's code merges it
// there first, and a builder only resolves the conflicts (launch, mergeDevelop).
function askToPr (t, prId, how) {
  const r = t.result || {}
  const p = (load('prwatch.json', {}).prs || {})[prId]
  if (!p) throw http(404, `PR #${prId} is not one of your open PRs`)
  const merge = !!r.merge
  const live = st.tasks.find(x => x.kind !== 'ask' && x.pr === prId && LIVE.includes(x.status))
  if (live && (['running', 'queued'].includes(live.status) || busyChat(live))) throw http(409, `A builder is already on PR #${prId}: "${live.title}". Tell it in that chat.`)
  const who = t.ask.from === 'You' ? 'You asked' : `${t.ask.from} asked${t.ask.space ? ' in Google Chat' : t.ask.jira ? ` on ${t.ask.jira.key}` : ''}`
  const brief = [
    `${who}: "${clip(t.ask.text, 800)}"`,
    r.request && `What they ask for: ${r.request}`,
    `The answer agent found: ${r.answer || 'nothing yet'}`,
    r.brief && `Its brief for you: ${r.brief}`
  ].filter(Boolean).join('\n')
  const todo = `${brief}\n\nDo what they ask on this PR, then run the code-review skill and the qa agent as in your instructions, then call report_result. Do not commit.`
  const what = merge ? 'Merge develop' : `Work on PR #${prId}`
  let b = live
  if (b) {
    Object.assign(b, { status: 'queued', queuedAt: Date.now(), notBefore: 0, mode: how, fromAsk: t.id, followUp: todo, mergeBase: merge, okToMerge: undefined })
    log(b, `From a question: you tapped ${what}, so it opens again here`)
  } else {
    b = newTask({ kind: 'pr-work', pr: prId, branch: p.branch, prTitle: p.title, prUrl: p.url, onRemote: true, title: `#${prId} ${shortTitle(p.title)}`.slice(0, 80), status: 'queued', mode: how, brief, briefFrom: 'ask', fromAsk: t.id, mergeBase: merge })
    log(b, `From a question: you tapped ${what}`)
  }
  t.builderTaskId = b.id
  const line = merge ? `Agent Hub merges ${repo.baseBranch} into PR #${prId}'s branch; a builder resolves any conflicts` : `A builder works on PR #${prId}, starting from the answer`
  log(t, line)
  if (!r.reply || !(t.ask.space || t.ask.jira) || t.ask.replySentAt) Object.assign(t, { status: 'done', doneAt: Date.now() })
  changed()
  pump()
  return line
}

// ---------- start-up ----------

export function startTasks () {
  // a task cut off by a restart carries on in its own chat (twice means stop)
  for (const t of st.tasks) {
    if (t.status !== 'running') { t.stopAsk = ''; continue }
    if (t.kind !== 'ask' && (t.stopAsk || st.paused)) { t.stopAsk ||= 'pause'; settleStop(t); continue }
    t.restarts = (t.restarts || 0) + 1
    if (t.restarts > 2) Object.assign(t, { status: 'failed', error: 'Agent Hub restarted during this task three times' })
    else if (t.kind === 'ask') Object.assign(t, { status: 'queued', queuedAt: Date.now(), followUp: t.chatId ? 'Agent Hub restarted while you were answering. Carry on from where you got to, then call answer.' : '' })
    else Object.assign(t, { status: 'queued', queuedAt: Date.now(), followUp: 'Agent Hub restarted while you were working on this task. Check where you got to (git status, git diff) and carry on, then call report_result. Its check of code-review and QA counts only source files in this worktree, not tests, docs or files elsewhere (a fix to that check came with this restart): if both already ran after your last source change, do not run them again, just report.' })
  }
  for (const t of st.tasks) t.acting = ''
  joinQueued()
  setTimeout(() => { try { backfillYou() } catch (e) { console.warn('score backfill:', e.message) } }, 5e3).unref()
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
  if (cfg.jiraMentions !== false) {
    setTimeout(() => mentions.check({ onMention: fromMention }), 60e3)
    setInterval(() => mentions.check({ onMention: fromMention }), cfg.mentionsEveryMinutes * 60e3)
  }
  if (triageCfg().enabled) {
    setTimeout(() => checkTriageNow(), 120e3)
    setInterval(() => checkTriageNow(), triageCfg().everyMinutes * 60e3)
  }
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
