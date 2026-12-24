// The one-brain day. Readers fetch facts, the verifier checks them, the Brain (the only decider) plans the
// day and proposes tasks, builders do approved tasks one at a time and a checker reviews each. Nothing is
// posted outside this machine unless the user taps Send on a draft; that send is done here, in code.
//
// The day starts when the user shows up after a break, not at a clock time: the laptop opening (sign-in,
// unlock, wake; see scripts/on-open.ps1), the server starting, or the app being opened.
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import * as agent from '../agent.js'
import * as bitbucket from '../bitbucket.js'
import { config, dataDir, root } from '../config.js'
import { dbQueryTool, isDatabase, mcpServersFor } from '../dbtools.js'
import * as deps from '../deps.js'
import * as git from '../git.js'
import * as jira from '../jira.js'
const jiraApi = jira // the shadowed name inside readAll
import { notify } from '../notify.js'
import * as ppl from '../ppl.js'
import * as tasks from '../tasks.js'
import { reviewComment } from '../prwatch.js'
import { append, load, save } from '../store.js'
import { setRouter } from '../watcher.js'
import * as L from './lessons.js'
import * as P from './prompts.js'
import * as readers from './readers.js'

export const MARK = '🧠 Brain inbox' // also matched in web/src (WATCH marks)
const cfg = config.brain
const repo = config.repos.find(r => r.name === cfg.repo)
fs.mkdirSync(path.join(dataDir, 'brain'), { recursive: true })

// The read tools of whichever Atlassian connector is set up: the old one, "Atlassian MCP" (v2) or "Atlassian Rovo".
const ATLASSIAN_READ = ['claude_ai_Atlassian', 'claude_ai_Atlassian_MCP', 'claude_ai_Atlassian_Rovo'].flatMap(server =>
  ['searchJiraIssuesUsingJql', 'getJiraIssue', 'getAccessibleAtlassianResources', 'atlassianUserInfo', 'lookupJiraAccountId', 'search', 'fetch', 'getJiraIssueRemoteIssueLinks', 'getConfluencePage']
    .map(t => `mcp__${server}__${t}`))
// The user's postgres MCP servers (user scope, and the repo's local scope in ~/.claude.json), reached through
// db_query (dbtools.js); agent.js lets agents that never post run one plain read per query.
const DB_SERVERS = Object.fromEntries(Object.entries(mcpServersFor(repo.path)).filter(([, s]) => isDatabase(s)))

// Lean sessions for the short read-only roles. Measured: a session normally starts with ~52K tokens (Claude Code's
// instructions, every tool, every skill, every MCP server); with only the tools a role uses, no skill list and no
// outside MCP servers it starts at ~15K (~24K with the repo's CLAUDE.md, which reviewers need). Jira then comes
// through the in-process jira tools with the user's own token; without a token the roles keep the Atlassian connector.
const LEAN_TOOLS = ['Read', 'Grep', 'Glob', 'Bash']
const lean = ({ repoRules = false } = {}) => jira.hasToken()
  ? { tools: LEAN_TOOLS, skills: [], strictMcpConfig: true, settingSources: repoRules ? ['project'] : [] }
  : { skills: [] }
const jiraTools = () => !jira.hasToken() ? [] : [
  tool('jira_search', 'Search Jira with JQL, read-only and as the user. One line per issue: key, summary, status, assignee, updated, link.', { jql: z.string(), max: z.number().optional() },
    async a => {
      try {
        const issues = await jira.search(a.jql, ['summary', 'status', 'assignee', 'updated'], Math.min(a.max || 20, 50))
        return ok(issues.map(i => `${i.key} ${i.fields.summary} · ${i.fields.status?.name} · ${i.fields.assignee?.displayName || 'nobody'} · updated ${i.fields.updated?.slice(0, 16)} · ${config.jira.site}/browse/${i.key}`).join('\n') || 'No issues.')
      } catch (e) { return fail(e.message) }
    }),
  tool('jira_issue', 'Read one Jira issue, read-only: fields, description, links and the last comments.', { key: z.string(), comments: z.number().optional() },
    async a => { try { return ok(await jira.issueText(a.key, Math.min(a.comments || 5, 20))) } catch (e) { return fail(e.message) } })
]
const SAFE_READ = [
  'Read', 'Grep', 'Glob',
  ...['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'worktree list', 'fetch'].map(c => `Bash(git ${c}:*)`),
  `Bash(node "${bitbucket.cliPath}" GET:*)`, `Bash(node ${bitbucket.cliPath} GET:*)`,
  ...['ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'wc'].map(c => `Bash(${c}:*)`), 'Bash(pwd)'
]

let st = { enabled: false, lastActivity: 0, dayId: null, readers: {}, checked: {}, standup: null, ...load('brain/state.json', {}) }
st.checked ||= {}

// Lessons (lessons.js): the user's corrections of the Brain, and what the learner took from mistakes that got past us.
export function deleteLesson (id) {
  L.remove(id)
  changed()
  return status()
}
const learnQueue = [] // mistakes waiting for the learner (see "learning" below)
let learnWorking = null
const dayFile = id => `brain/day-${id}.json`
const dateOf = ts => new Date(ts).toLocaleDateString('en-CA')
let day = st.dayId ? load(dayFile(st.dayId), null) : null
const loadDay = id => id === day?.id ? day : id ? load(dayFile(id), null) : null

// ---------- state and events ----------

export function status () {
  const d = day
  const count = s => d ? d.facts.filter(f => f.status === s).length : 0
  return {
    enabled: st.enabled,
    lastActivity: st.lastActivity,
    readers: st.readers,
    models: cfg.models,
    working,
    checking: qaWorking,
    lessons: L.all(),
    learning: { working: learnWorking, queued: learnQueue.map(j => j.title), runs: L.runs().slice(0, 10), model: cfg.models.learner || cfg.models.brain },
    standupTarget: st.standup?.label || '',
    jiraToken: jira.hasToken(),
    ppl: ppl.status(),
    day: d && {
      id: d.id,
      startedAt: d.startedAt,
      trigger: d.trigger,
      stage: d.stage,
      stageAt: d.stageAt,
      error: d.error || '',
      brainChatId: d.brainChatId,
      go: d.go,
      plan: d.plan,
      state: d.state,
      wrapup: d.wrapup,
      updatingAt: d.updatingAt && Date.now() - d.updatingAt < 10 * 60e3 ? d.updatingAt : 0,
      journal: d.journal.slice(-30),
      facts: d.facts.map(({ meta, ...f }) => f),
      counts: { facts: d.facts.length, verified: count('verified'), stale: count('stale'), wrong: count('wrong'), unverified: count('unverified') },
      tasks: d.tasks,
      drafts: d.drafts,
      stages: d.stages || {},
      ready: d.ready || [],
      checks: d.checks || [],
      cleanup: d.cleanup || [],
      standupPostedAt: d.standupPostedAt || 0
    }
  }
}

let saveTimer
function changed () {
  if (day) save(dayFile(day.id), day)
  save('brain/state.json', st)
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => agent.bus.emit('event', { type: 'brain', data: status() }), 100)
}

const stage = (name, extra = {}) => {
  day.stage = name
  day.stageAt = Date.now()
  day.stages ||= {}
  day.stages[name] = { at: Date.now(), ...extra }
  changed()
}

const journal = text => { day.journal.push({ ts: Date.now(), text }); changed() }

// ---------- running role agents ----------

// Each role agent hands in its result through a submit tool; we wait for it here.
const pending = new Map() // chatId → { want, resolve, reject, result, reminded }
const waitFor = (chatId, want) => new Promise((resolve, reject) => pending.set(chatId, { want, resolve, reject }))
function handIn (chatId, want, result) {
  const p = pending.get(chatId)
  if (p && p.want === want) p.result = result
}
agent.hooks.on('turn_end', ({ chatId, ok, text }) => {
  const p = pending.get(chatId)
  if (!p) return
  if (p.result !== undefined) { pending.delete(chatId); return p.resolve(p.result) }
  if (!ok) { pending.delete(chatId); return p.reject(new Error(text || 'The agent stopped')) }
  if (!p.reminded) {
    p.reminded = true
    try { return agent.send(chatId, `You ended without calling ${p.want}. Call it now with your result.`) } catch (e) { pending.delete(chatId); return p.reject(e) }
  }
  pending.delete(chatId)
  p.reject(new Error(`The agent ended without calling ${p.want}`))
})

async function runRole ({ kind, title, model, prompt, want, worktree = false, branch, cwd, permissionMode = 'default', meta, onChat }) {
  const chat = await agent.createChat({ title, repo: repo.name, model, permissionMode, worktree, branch, cwd, kind, meta: { dayId: day?.id, ...meta } })
  onChat?.(chat)
  const done = waitFor(chat.id, want)
  agent.send(chat.id, prompt)
  return { chat, result: await done }
}

const ok = text => ({ content: [{ type: 'text', text }] })
const fail = text => ({ content: [{ type: 'text', text }], isError: true })
export const toolsOf = new Map() // chatId → tool definitions (lets tests call the handlers directly)
const server = (chat, tools) => {
  toolsOf.set(chat.id, tools)
  return { brain: createSdkMcpServer({ name: 'brain', version: '1.0.0', tools }) }
}

const FACT = z.object({ kind: z.string().describe('e.g. jira'), title: z.string(), detail: z.string().optional(), url: z.string().describe('link to the source'), key: z.string().optional() })

const ROLES = {
  'brain-reader': {
    note: P.READER_NOTE, quiet: true, readOnly: true, noPosting: true,
    options: chat => ({
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...ATLASSIAN_READ, ...SAFE_READ],
      mcpServers: server(chat, [tool('submit_facts', 'Hand in the facts you fetched. Facts only, each with its source link.', { facts: z.array(FACT), notes: z.string().optional() },
        async a => { handIn(chat.id, 'submit_facts', a); return ok(`Received ${a.facts.length} facts.`) })])
    })
  },
  'brain-verifier': {
    note: P.VERIFIER_NOTE, quiet: true, readOnly: true, noPosting: true,
    options: chat => ({
      ...lean(),
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...ATLASSIAN_READ, ...SAFE_READ],
      mcpServers: server(chat, [tool('submit_verdicts', 'Hand in one verdict per fact id.', {
        verdicts: z.array(z.object({ id: z.string(), status: z.enum(['verified', 'stale', 'wrong', 'unverified']), note: z.string().describe('what the source says now, in one line') }))
      }, async a => { handIn(chat.id, 'submit_verdicts', a); return ok(`Received ${a.verdicts.length} verdicts.`) }), ...jiraTools()])
    })
  },
  brain: {
    note: () => P.BRAIN_NOTE + L.textFor('brain'), quiet: true, readOnly: true, noPosting: true,
    // where it decides what to do instead: point a refused commit or push at the draft that does it on the user's tap
    denyHint: (name, input) => /^(Bash|PowerShell)$/.test(name) && /\bgit\s+(add|commit|push)\b/.test(input?.command || '')
      ? 'You cannot run git add, commit or push, and you must not ask the user to run them either. Call draft with type git-commit-push instead: target.branch = the branch checked out there, target.files = the changed files, target.path if it is not the main checkout, text = the commit message in the team\'s format (no --no-verify; the repo\'s hooks run). The user taps Commit & push in Needs you and Agent Hub commits exactly those files and pushes.'
      : '',
    // lean, with no outside MCP server: the databases through db_query (dbtools.js), each started on its first query
    // instead of all of them with every update's fresh session
    // repoRules: it plans the builders' tasks, so it reads the repo's CLAUDE.md (~5K tokens, cached) like the reviewers
    options: chat => ({
      ...lean({ repoRules: true }),
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...ATLASSIAN_READ, ...SAFE_READ],
      mcpServers: server(chat, [...brainTools(chat), dbQueryTool(tool, repo.path, Object.keys(DB_SERVERS)), ...jiraTools()].filter(Boolean))
    })
  },
  'brain-qa': {
    note: () => P.QA_NOTE + L.textFor('qa'), quiet: true, readOnly: true, noPosting: true,
    options: chat => ({
      // keeps Claude in Chrome, so not fully lean: no skill list and no settings files
      skills: [], settingSources: [],
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...ATLASSIAN_READ, ...SAFE_READ, 'Bash(node:*)', 'Bash(npx playwright:*)', 'mcp__claude-in-chrome'],
      mcpServers: server(chat, [tool('submit_qa', 'Hand in the preview check: each requirement met or not, with evidence.', {
        pass: z.boolean(), summary: z.string(), criteria: z.array(z.object({ text: z.string(), met: z.boolean(), evidence: z.string() })), blocked: z.string().optional().describe('why you could not check, if so')
      }, async a => { handIn(chat.id, 'submit_qa', a); return ok('Received.') }), ...jiraTools()])
    })
  },
  'brain-builder': {
    note: () => P.BUILDER_NOTE + L.textFor('builder'), quiet: true, noPosting: true,
    // build, lint and tests take a while; commits stay in its own worktree; node_modules comes linked (deps.js)
    maxTurnMinutes: 120, localCommits: true, waitForDeps: true,
    options: chat => ({
      allowedTools: ['mcp__brain', 'mcp__claude-in-chrome', 'Bash(git commit:*)'], // Chrome: limited in agent.js (look anywhere, act only on test sites)
      mcpServers: server(chat, [tool('report_result', 'Finish your task: what you did, or the question that blocks you.', {
        status: z.enum(['done', 'blocked', 'question']), summary: z.string(), commits: z.array(z.string()).optional(), question: z.string().optional()
      }, async a => { handIn(chat.id, 'report_result', a); return ok('Reported. You can stop now.') })])
    })
  },
  'brain-checker': {
    note: () => P.CHECKER_NOTE + L.textFor('checker'), quiet: true, readOnly: true, noPosting: true, maxTurnMinutes: 60,
    options: chat => ({
      ...lean({ repoRules: true }),
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...SAFE_READ, 'Bash(npx jest:*)', 'Bash(npm test:*)', 'Bash(npx vitest:*)'],
      mcpServers: server(chat, [tool('submit_check', 'Hand in your review: each acceptance criterion met or not, with evidence, and each review lesson you checked.', {
        pass: z.boolean(), criteria: z.array(z.object({ text: z.string(), met: z.boolean(), evidence: z.string() })),
        lessons: z.array(z.object({ id: z.string(), broken: z.boolean(), evidence: z.string() })).optional().describe('the review lessons that apply to this diff; broken: the diff repeats that mistake'),
        notes: z.string().optional()
      }, async a => { handIn(chat.id, 'submit_check', a); return ok('Received.') })])
    })
  },
  'brain-reviewer': {
    note: () => P.REVIEWER_NOTE + L.textFor('checker'), quiet: true, readOnly: true, noPosting: true, maxTurnMinutes: 60,
    options: chat => ({
      ...lean({ repoRules: true }),
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...SAFE_READ],
      mcpServers: server(chat, [tool('submit_review', 'Hand in the review: every finding with file:line, severity, problem and why, and the review lessons you checked.', {
        findings: z.array(z.object({
          file: z.string(), line: z.number().optional(),
          severity: z.enum(['must fix', 'could break', 'check intent', 'follow-up']),
          issue: z.string(), why: z.string()
        })),
        lessons: z.array(z.object({ id: z.string(), broken: z.boolean(), evidence: z.string() })).optional(),
        summary: z.string()
      }, async a => { handIn(chat.id, 'submit_review', a); return ok(`Received ${a.findings.length} findings.`) })])
    })
  },
  'brain-learner': {
    note: P.LEARNER_NOTE, quiet: true, readOnly: true, noPosting: true,
    options: chat => ({
      ...lean({ repoRules: true }),
      onlyAllowedTools: true, allowedTools: ['mcp__brain', ...ATLASSIAN_READ, ...SAFE_READ],
      mcpServers: server(chat, [tool('submit_lessons', 'Hand in what this mistake teaches: lessons to add or reinforce (an empty list when there is nothing to learn), and the points you skipped with why.', {
        lessons: z.array(z.object({
          action: z.enum(['add', 'reinforce']),
          id: z.string().optional().describe('the existing lesson\'s id, for reinforce'),
          text: z.string().max(300).describe('the rule, checkable against a diff: "When <situation>, <check or do>."'),
          why: z.string().max(300).describe('the example that taught it: who caught what, where'),
          for: z.array(z.enum(['builder', 'checker', 'qa'])).min(1),
          area: z.string().optional().describe('path glob it applies to, e.g. src/modules/livemonitoring/**; omit for the whole repo'),
          url: z.string().optional().describe('link to the comment or report'),
          missedBy: z.enum(['checker', 'builder', 'self-review', 'qa', 'unknown']).optional()
        })).max(5),
        skipped: z.array(z.object({ what: z.string(), reason: z.string() })).optional(),
        notes: z.string().optional()
      }, async a => { handIn(chat.id, 'submit_lessons', a); return ok('Received.') }), ...jiraTools()])
    })
  }
}
for (const [kind, spec] of Object.entries(ROLES)) agent.registerKind(kind, spec)

// New ticket work goes only to the user's own tickets, and never to one that already has work. Throws the reason.
let fetchedAt = 0
async function checkTicket (key) {
  if (jira.hasToken()) {
    const issue = await jira.getIssue(key, ['assignee', 'status']).catch(() => null) // Jira down: the branch check still runs
    const who = issue?.fields?.assignee
    if (issue && who?.accountId !== config.jira.accountId) {
      throw new Error(`${key} is assigned to ${who?.displayName || 'nobody'}, not the user (${config.jira.name}), and is in ${issue.fields.status?.name || 'an unknown status'}. Only propose builder work on the user's own tickets. If the user asked for this ticket, call again with userAsked set to their words.`)
    }
  }
  if (Date.now() - fetchedAt > 10 * 60e3) { await git.fetchRemote(repo).catch(() => {}); fetchedAt = Date.now() }
  const w = await git.ticketWork(repo, key).catch(() => ({ branches: [], elsewhere: [], merged: [] }))
  if (w.branches.length || w.elsewhere.length || w.merged.length) {
    const where = [
      ...[...w.branches, ...w.elsewhere].map(b => `branch ${b.branch} (${b.count} commit${b.count === 1 ? '' : 's'}, latest: ${b.commits[0]})`),
      ...(w.merged.length ? [`on ${repo.baseBranch}: ${w.merged[0]}`] : [])
    ].join('; ')
    throw new Error(`${key} already has work: ${where}. Do not start it again from scratch. If it is the user's work in progress, say so under needsYou; if a fix there needs a builder, propose a review-fix on that branch. If the user asked for a fresh start, call again with userAsked set to their words.`)
  }
}

// The user's rule: work for a ticket that has their open PR goes on that PR's source branch (a fix for its review
// comments belongs in that PR), never on a new branch or in a second PR, unless the user's own words ask for one.
const TICKET_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/
const NEW_BRANCH = /\b(new|separate|another|fresh|different|second)\s+(branch|pr|pull request)\b/i
function openPrFor (key) {
  const re = new RegExp(`\\b${key}\\b`, 'i')
  const hits = Object.entries(load('prwatch.json', {}).prs || {}).filter(([, p]) => re.test(`${p.title} ${p.branch || ''}`))
  return hits.length === 1 ? { pr: Number(hits[0][0]), branch: hits[0][1].branch, title: hits[0][1].title } : null
}
function checkPrBranch (a) {
  const key = (a.ticket || a.title.toUpperCase().match(TICKET_KEY)?.[0] || '').toUpperCase()
  const open = key && openPrFor(key)
  if (!open || NEW_BRANCH.test(a.userAsked || '')) return
  if (a.branch && a.branch === open.branch && (!a.pr || a.pr === open.pr)) return
  const where = open.branch ? `its source branch ${open.branch}` : 'its source branch (read it with the Bitbucket helper)'
  throw new Error(`${key} has the user's open PR #${open.pr} "${open.title}". Work for it goes on that PR: use pr ${open.pr} and branch ${open.branch || '<its source branch>'} (for a builder task: kind review-fix, with instructions for that branch), so a push updates #${open.pr}. Never a new branch or a second PR, and do not ask the user which branch: it is ${where}. Only the user's own words asking for a new branch (in userAsked) change this.`)
}

const DRAFT_TYPES = ['bitbucket-comment', 'bitbucket-pr', 'git-push', 'git-commit-push', 'chat-dm', 'jira-worklog', 'ppl-day', 'note']
function brainTools (chat) {
  const forToday = fn => async a => {
    if (!day || chat.meta?.dayId !== day.id) return fail('This Brain chat belongs to an earlier day; nothing was changed.')
    try { return ok(await fn(a)) } catch (e) { return fail(e.message) }
  }
  const short = () => Math.random().toString(36).slice(2, 8)
  return [
    tool('set_plan', 'The start of day for the user: what is left over, the top tasks in order, what needs them, extras and risks. factIds point at the verified facts each line rests on.', {
      summary: z.string().describe('two sentences at most'),
      leftovers: z.array(z.object({ text: z.string(), factIds: z.array(z.string()).optional() })),
      top: z.array(z.object({ title: z.string(), why: z.string(), estimateMinutes: z.number().optional(), taskId: z.string().optional(), factIds: z.array(z.string()).optional() })).max(5),
      needsYou: z.array(z.object({ text: z.string(), factIds: z.array(z.string()).optional() })),
      extras: z.array(z.object({ text: z.string(), factIds: z.array(z.string()).optional() })),
      risks: z.array(z.object({ text: z.string() })),
      standup: z.string().optional().describe('the user\'s standup update in their voice: Yesterday / Today / Blockers, a few short lines, ticket keys, verified facts only')
    }, forToday(a => {
      day.plan = { ...a, at: Date.now() }
      handIn(chat.id, 'set_plan', a)
      changed()
      return 'Plan saved. The user sees it on the Today card.'
    })),
    tool('propose_task', "Put one item for a builder in today's plan. When the user taps Approve plan it becomes a task chat (its own worktree, code-review and QA, the user ships it). kind ticket builds a ticket of the user's, investigate finds the cause of one without changing code, review-fix works on one of the user's open PRs (give the PR number and its source branch). instructions is your triage note, which becomes the builder's brief: what is clear, what to check first, what is risky, what to ask.", {
      title: z.string(), kind: z.enum(['review-fix', 'ticket', 'investigate']), order: z.number().optional().describe('its place in the day: 1 runs first'), pr: z.number().optional(), branch: z.string().optional().describe('existing branch to work on (a PR source branch)'),
      ticket: z.string().optional(), instructions: z.string(), acceptance: z.array(z.string()).min(1), url: z.string().optional(),
      userAsked: z.string().optional().describe('the user\'s own words, when they asked for this exact task: needed for a ticket that is not theirs or already has work')
    }, forToday(async a => {
      if (a.kind === 'review-fix' && (!a.branch || !a.pr)) throw new Error('A review fix needs the PR number and its source branch')
      if (a.kind !== 'review-fix' && !a.ticket) throw new Error(`A ${a.kind} item needs the ticket key`)
      // the task flow (tasks.js) already works on new PR comments and the user's tickets, each in its own chat
      const busy = tasks.activeFor({ pr: a.pr, branch: a.branch, ticket: a.ticket })
      if (busy) throw new Error(`Already handled in its own task chat: "${busy.title}" (${busy.status}). New review comments on the user's PRs and their tickets start there by themselves now, and the user approves the commit, push and reply in that chat. Do not propose it again.`)
      checkPrBranch(a)
      if (a.kind === 'ticket' && a.ticket && !a.userAsked && !a.branch) await checkTicket(a.ticket.toUpperCase())
      const t = { id: `t-${short()}`, ...a, status: day.go ? 'proposed-later' : 'proposed', createdAt: Date.now() }
      day.tasks.push(t)
      changed()
      return `${t.id} is in the plan${a.order ? ` at #${a.order}` : ''}. It starts when the user taps Approve plan.`
    })),
    // a question from Google Chat goes to the answer agent (tasks.js asks) at once: read-only and cheap, so no Approve plan
    tool('answer_question', 'Hand a question someone asked the user in Google Chat to the answer agent: a small read-only agent (Sonnet) that checks the code on develop, the databases and Jira, answers it for the user and drafts the reply in their voice. It starts at once, without Approve plan; the user reads the answer and sends the reply from its task card, or starts a builder from there when a code change is needed. Use it when someone asks the user to check, look into or explain something about the code, data, a ticket or a bug. Not for greetings, scheduling or what only the user can answer (their plans, opinions, availability).', {
      factId: z.string().describe('the Google Chat fact\'s id: the [id] in the update'),
      question: z.string().optional().describe('the question in a sentence or two, when the message alone is unclear (it refers to earlier messages, or mixes several things)')
    }, forToday(a => {
      const f = day.facts.find(x => x.id === a.factId)
      if (!f || !/^chat-/.test(f.kind)) throw new Error(`${a.factId} is not a Google Chat message in today's facts`)
      const m = f.meta || {}
      const t = tasks.ask({ text: m.text || f.detail || f.title, question: a.question, from: m.sender || 'Someone', space: m.space, message: m.message, thread: m.thread, dm: !!m.dm, spaceName: m.spaceName, url: f.url, at: m.at })
      journal(`Gave ${m.sender || 'someone'}'s question to the answer agent (${t.id}).`)
      return `${t.id}: the answer agent is on it. The user sees its answer and reply on the task card and sends the reply from there: do not draft a reply to this message.`
    })),
    // so it can replace its own wrong proposal instead of asking the user to drop it
    tool('drop_proposal', 'Withdraw a task you proposed that has not started yet (waiting for Go), e.g. to replace it with a corrected one.', { taskId: z.string(), reason: z.string() },
      forToday(a => {
        const t = day.tasks.find(x => x.id === a.taskId)
        if (!t || !['proposed', 'proposed-later'].includes(t.status)) throw new Error(`${a.taskId} is not a proposal waiting for Go${t ? ` (it is ${t.status})` : ''}; only the user can stop or close started tasks`)
        Object.assign(t, { status: 'dropped', dropReason: `withdrawn by the Brain: ${a.reason}` })
        journal(`Withdrew "${t.title}": ${a.reason}.`)
        changed()
        return `${t.id} withdrawn.`
      })),
    tool('read_task', 'Read one task chat: its status, phase, report, log and the last steps of its chat. Use it before you tell the user whether a stuck or failing task should keep going.', { taskId: z.string().optional(), ticket: z.string().optional(), pr: z.number().optional() },
      async a => {
        const t = tasks.status().tasks.find(x => (a.taskId && x.id === a.taskId) || (a.ticket && x.ticket === a.ticket.toUpperCase()) || (a.pr && x.pr === a.pr))
        if (!t) return fail('No task chat for that')
        const items = t.chatId ? await agent.history(t.chatId).catch(() => []) : []
        const steps = items.slice(-40).map(i => i.kind === 'tool' ? `· ${i.name} ${i.summary || ''}` : i.kind === 'text' ? `builder: ${i.text.slice(0, 300)}` : i.kind === 'user' ? `user: ${i.text.slice(0, 200)}` : i.kind === 'result' && !i.ok ? `error: ${i.text}` : '').filter(Boolean)
        return ok(`${t.title}: ${t.status}${t.working ? `, working: ${t.phaseLabel || ''}` : ''} · cost $${t.costUsd} · review rounds ${t.reviewRounds || 0}, QA runs ${t.qaRuns || 0}\nReport: ${t.result ? JSON.stringify({ status: t.result.status, summary: t.result.summary, qa: t.result.qa, question: t.result.question }) : 'none yet'}\nLog:\n${(t.log || []).slice(-10).map(l => `- ${new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${l.text}`).join('\n')}\nLast steps:\n${steps.join('\n')}`.slice(0, 12000))
      }),
    tool('set_state', 'Keep the Now / Next / Waiting on board current.', { now: z.string(), next: z.array(z.string()), waiting: z.array(z.string()) },
      forToday(a => { day.state = a; changed(); return 'Board updated.' })),
    tool('draft', 'Prepare something to send. It is never sent by you: the user reviews it and taps Send. Types: bitbucket-comment (target.pr, optional target.parentCommentId), bitbucket-pr (target.branch, target.destination; title is the PR title, text the description), git-push (target.taskId, target.branch to push to), git-commit-push (the user\'s own uncommitted changes, when they ask to commit and push them: target.branch = the branch checked out there, target.files = the changed files to commit, target.path = the worktree if not the main checkout; text is the commit message in the team\'s format), chat-dm (target.email), jira-worklog (target.issue, target.timeSpent like "1h 30m", optional target.started ISO time; text is the work description), ppl-day (the PPL attendance day log: target.kind "start" with the day\'s plan, or "end" with what was done; optional target.location; target.date YYYY-MM-DD to end an earlier day the facts show was left open), note (anything else, for the user to copy).', {
      type: z.enum(DRAFT_TYPES), title: z.string(), text: z.string(), why: z.string(),
      target: z.object({ pr: z.number().optional(), parentCommentId: z.number().optional(), taskId: z.string().optional(), branch: z.string().optional(), destination: z.string().optional(), email: z.string().optional(), url: z.string().optional(), issue: z.string().optional(), timeSpent: z.string().optional(), started: z.string().optional(), kind: z.enum(['start', 'end']).optional(), location: z.string().optional(), date: z.string().optional(), files: z.array(z.string()).optional(), path: z.string().optional() })
    }, forToday(async a => {
      const handled = (a.type === 'bitbucket-comment' && tasks.activeFor({ pr: a.target.pr })) || (a.type === 'git-push' && tasks.activeFor({ branch: a.target.branch }))
      if (handled) throw new Error(`PR work for this is handled in its own task chat: "${handled.title}". The reply and the push are drafted and sent from there; do not draft them here.`)
      if (a.type === 'git-commit-push') {
        a.target.path = await git.checkCommitTarget(repo, a.target)
        a.target.behind = await git.behindRemote(a.target.path, repo.remote, a.target.branch).catch(() => 0) // shown on the draft
        checkPrBranch({ title: a.title, ticket: a.target.branch.toUpperCase().match(TICKET_KEY)?.[0], branch: a.target.branch, pr: a.target.pr })
      }
      const need = { 'bitbucket-comment': ['pr'], 'bitbucket-pr': ['branch'], 'git-push': ['taskId', 'branch'], 'git-commit-push': ['branch', 'files'], 'chat-dm': ['email'], 'jira-worklog': ['issue', 'timeSpent'], 'ppl-day': ['kind'], note: [] }[a.type]
      if (a.type === 'jira-worklog' && !/^\s*(\d+(\.\d+)?[wdhm]\s*)+$/.test(a.target.timeSpent || '')) throw new Error('timeSpent must look like "1h 30m"')
      // one day log of each kind: a newer draft replaces the unsent older one
      if (a.type === 'ppl-day') for (const old of day.drafts) if (old.type === 'ppl-day' && old.target.kind === a.target.kind && old.status === 'waiting') old.status = 'superseded'
      const missing = need.filter(k => a.target[k] === undefined || a.target[k] === '')
      if (missing.length) throw new Error(`A ${a.type} draft needs target.${missing.join(' and target.')}`)
      if (a.type === 'git-push' && !day.tasks.some(t => t.id === a.target.taskId && t.chatId)) throw new Error(`No finished task ${a.target.taskId} with a worktree to push from`)
      const d = { id: `d-${short()}`, ...a, status: 'waiting', createdAt: Date.now() }
      day.drafts.push(d)
      changed()
      return `Draft ${d.id} is waiting for the user in Needs you.`
    })),
    tool('notify', 'Push one short notification to the user\'s phone. Only when they need to know or act.', { title: z.string().max(60), body: z.string().max(240) },
      forToday(a => { notify({ title: a.title, body: a.body, chatId: chat.id }); return 'Sent to the phone.' })),
    tool('journal', 'Record one decision and its reason in the day\'s notebook.', { text: z.string() }, forToday(a => { journal(a.text); return 'Noted.' })),
    tool('ready_to_merge', 'Tell the user a PR of theirs can be merged: pipeline green, a reviewer approved it or said it is OK to merge, and no open questions. They merge it themselves.', {
      pr: z.number(), title: z.string(), url: z.string(), reason: z.string().describe('the verified facts: who said OK, which pipeline passed')
    }, forToday(a => {
      day.ready ||= []
      if (day.ready.some(r => r.pr === a.pr)) return `#${a.pr} is already listed.`
      day.ready.push({ ...a, at: Date.now() })
      notify({ title: `Ready to merge: #${a.pr}`, body: `${a.title}. ${a.reason}`.slice(0, 240), chatId: chat.id })
      changed()
      return `#${a.pr} is shown as ready to merge and the user was notified.`
    })),
    tool('add_lesson', 'Remember something the user taught you by correcting you (dropping a task, discarding or editing a draft, telling you in chat), so you plan better on later days. One short rule.', { text: z.string().max(300) },
      async a => {
        const r = L.add({ text: a.text, for: ['brain'], origin: 'user' })
        changed()
        return ok(r.added ? 'Lesson saved. It is part of your instructions from now on.' : 'Already known.')
      }),
    tool('report_mistake', 'Someone\'s work let a mistake through and it was caught later: a QA FAIL on a ticket, the user fixing or rejecting a builder\'s or checker\'s result, a bug found after a PR. The learner turns it into a lesson for the builders, the checker or the preview QA. Not for your own planning mistakes (use add_lesson).', {
      title: z.string().max(100).describe('one line: what went wrong'),
      what: z.string().max(3000).describe('what was caught, by whom, and what the work did wrong; quote the report'),
      url: z.string().optional().describe('link to the report, comment or ticket'),
      pr: z.number().optional(), branch: z.string().optional(), ticket: z.string().optional(),
      taskId: z.string().optional().describe('the builder task whose work it was, if any')
    }, async a => {
      learn({ source: 'report', title: a.title, key: `report:${a.url || a.title}`, report: a })
      return ok('The learner will look at it and write a lesson if there is one.')
    }),
    tool('write_wrapup', 'Write the wrap-up of a day: it becomes the next day\'s leftovers. day defaults to today.', {
      day: z.string().optional(), done: z.array(z.string()), inProgress: z.array(z.string()), blocked: z.array(z.string()), promises: z.array(z.string()), tomorrow: z.array(z.string())
    }, async a => {
      const target = !a.day || a.day === day?.id ? day : loadDay(a.day)
      if (!target) return fail(`No notebook for ${a.day}`)
      const { day: _d, ...w } = a
      target.wrapup = { ...w, at: Date.now(), ...(target.wrapup ? { updates: (target.wrapup.updates || 0) + 1 } : {}) }
      if (target === day) { day.stage = day.stage === 'wrapping' ? 'wrapped' : day.stage; day.updatingAt = undefined; changed() } else save(dayFile(target.id), target)
      handIn(chat.id, 'write_wrapup', a)
      return 'Wrap-up saved.'
    })
  ]
}

// ---------- the day ----------

let starting = false
const label = id => new Date(`${id}T12:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })

async function ensureBrainChat () {
  if (agent.getChat(day.brainChatId)) return day.brainChatId
  const chat = await agent.createChat({ title: `Brain · ${label(day.id)}`, repo: repo.name, model: cfg.models.brain, permissionMode: 'default', worktree: false, kind: 'brain', meta: { dayId: day.id } })
  day.brainChatId = chat.id
  changed()
  return chat.id
}

const factLine = f => `- [${f.id}] (${f.kind}) ${f.title}${f.detail ? ` — ${f.detail}` : ''}${f.url ? ` <${f.url}>` : ''}${f.status === 'verified' ? '' : ` [${f.status}${f.note ? `: ${f.note}` : ''}]`}`

async function readAll (prev) {
  const since = Math.max(prev?.startedAt || 0, Date.now() - 7 * 864e5)
  // a network blip (often just after the laptop wakes) gets two more tries before a reader counts as failed
  const NETWORK = /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|socket hang up|timeout/i
  const attempt = async (fn, tries = 3) => {
    try { return await fn() } catch (e) {
      if (tries <= 1 || !NETWORK.test(`${e.message} ${e.cause?.code || ''}`)) throw e
      await new Promise(r => setTimeout(r, 15e3))
      return attempt(fn, tries - 1)
    }
  }
  const run = async (key, fn) => {
    try {
      const r = await attempt(fn)
      const facts = Array.isArray(r) ? r : r.facts
      st.readers[key] = { at: Date.now(), ok: true, count: facts.length, missing: r.missing || [] }
      return facts
    } catch (e) {
      st.readers[key] = { at: Date.now(), ok: false, error: e.message, count: 0 }
      return []
    } finally { changed() }
  }
  const lists = await Promise.all([
    run('git', () => readers.gitReader(repo)),
    run('bitbucket', () => readers.bitbucketReader(repo)),
    run('notebook', async () => readers.notebookReader(prev)),
    cfg.google ? run('google', () => readers.googleReader(since)) : []
  ])
  let facts = lists.flat()
  // is the PPL sign-in still good? Better to renew it in the morning than to find out when posting the day log
  await run('ppl', async () => {
    const s = await ppl.check()
    if (s.ok === false) return [readers.fact({ kind: 'ppl', title: 'PPL sign-in has expired: the day log cannot be posted until the user signs in again (Needs you → PPL)', source: 'ppl:auth/me' })]
    if (!s.ok) return []
    // the last few days on PPL: an earlier day left open needs its end-of-day log; has today started?
    const today = new Date().toLocaleDateString('en-CA')
    const out = []
    for (const d of await ppl.timeline(5)) {
      const date = String(d.date).slice(0, 10)
      if (date === today) out.push(readers.fact({ kind: 'ppl', title: d.start_on ? `PPL: today was started at ${d.start_on}${d.start_task ? ` ("${d.start_task.slice(0, 80)}")` : ''}` : 'PPL: today has not been started yet', source: `ppl:duty/${date}` }))
      else if (d.duty_id && !d.end_on && d.can_end) out.push(readers.fact({ kind: 'ppl', title: `PPL: ${date} was started but never ended (no end-of-day log)`, detail: d.start_task ? `It started with: ${d.start_task.slice(0, 200)}` : '', source: `ppl:duty/${date}`, meta: { date, dutyId: d.duty_id } }))
    }
    return out
  }).then(f => { facts = facts.concat(f) })
  // worktrees that hold nothing of the user's: offered for clean-up in Needs you, never removed without a tap
  await run('cleanup', async () => {
    day.cleanup = await readers.cleanupCandidates(repo, agent.listChats().map(c => c.cwd))
    return day.cleanup.length ? [readers.fact({ kind: 'cleanup', title: `${day.cleanup.length} worktree${day.cleanup.length === 1 ? '' : 's'} can be removed: nothing in them is yours to lose`, detail: day.cleanup.map(c => `${c.branch} (${c.reason})`).join('; '), source: 'git:worktrees' })] : []
  }).then(f => { facts = facts.concat(f) })
  // the task chats (tasks.js): what is working, waiting for the user, queued or offered
  await run('tasks', async () => tasks.status().tasks.filter(t => t.status !== 'closed' && !(t.status === 'done' && Date.now() - (t.doneAt || 0) > 2 * 864e5)).map(t =>
    readers.fact({ kind: 'task', title: `Task ${t.title}: ${t.status}${t.working ? ' (working now)' : ''}`, detail: [t.result?.summary, t.result?.question && `Question: ${t.result.question}`, t.note].filter(Boolean).join(' · '), source: `task:${t.id}`, meta: { taskId: t.id, ticket: t.ticket, pr: t.pr } })
  )).then(f => { facts = facts.concat(f) })
  if (cfg.jira) {
    const jira = await run('jira', async () => {
      const { site, accountId, name } = config.jira
      if (!accountId) throw new Error('Set jira.accountId in config.json: the Atlassian connector may be signed in as someone else')
      // with the user's own token, Jira is read by plain code: no tokens, no verifier needed, and read as the user
      if (jiraApi.hasToken() && cfg.jiraReader !== 'agent') return readers.jiraReader(since, config.jira)
      const me = `"${accountId}"`
      const host = new URL(site).host
      const { result } = await runRole({
        kind: 'brain-reader', title: `Jira reader · ${label(day.id)}`, model: cfg.models.reader, want: 'submit_facts',
        prompt: `Fetch the Jira facts of ${name || 'the user'} (Jira accountId ${accountId}) with the Atlassian tools, using cloudId "${host}". The Atlassian tools may be signed in as someone else, so never use currentUser(); use the account id exactly as in the JQL below.
1. Issues assigned to the user that are not done: JQL \`assignee = ${me} AND statusCategory != Done ORDER BY priority DESC, updated DESC\` (up to 30).
2. Issues the user is assigned to, reported or watches that changed since ${new Date(since).toISOString().slice(0, 16).replace('T', ' ')}: JQL \`(assignee = ${me} OR reporter = ${me} OR watcher = ${me}) AND updated >= "${new Date(since).toISOString().slice(0, 10)}" ORDER BY updated DESC\` (up to 30).
For each issue hand in one fact: kind "jira", key, title "<KEY> <summary>", detail with status, priority, labels, due date, sprint if shown, and what changed recently (status change, a comment mentioning the user, reassignment) if the tools show it, and url ${site}/browse/<KEY>. Then call submit_facts.`
      })
      if (result.notes) journal(`Jira reader: ${result.notes}`)
      return result.facts.map(f => readers.fact({ kind: f.kind || 'jira', title: f.title, detail: f.detail, url: f.url, source: `jira:${f.key || f.url}`, origin: 'agent', meta: { key: f.key } }))
    })
    facts = facts.concat(jira)
  }
  return facts
}

async function verify (facts) {
  const todo = facts.filter(f => f.status === 'pending')
  if (!todo.length) return
  stage('verifying', { count: todo.length })
  const { result } = await runRole({
    kind: 'brain-verifier', title: `Verifier · ${label(day.id)}`, model: cfg.models.verifier, want: 'submit_verdicts',
    prompt: `Re-check each fact below at its source now, then call submit_verdicts with one verdict per id.\n\n${todo.map(f => `- [${f.id}] (${f.kind}, from ${f.origin === 'notebook' ? 'yesterday\'s notebook' : 'a reader agent'}) ${f.title}${f.detail ? ` — ${f.detail}` : ''}${f.url ? ` <${f.url}>` : ''}${f.meta?.task?.branch ? ` (branch ${f.meta.task.branch})` : ''}`).join('\n')}`
  })
  const now = Date.now()
  for (const v of result.verdicts) {
    const f = facts.find(x => x.id === v.id)
    if (f) Object.assign(f, { status: v.status, note: v.note, checkedAt: now })
  }
  for (const f of todo) if (f.status === 'pending') Object.assign(f, { status: 'unverified', note: 'the verifier gave no verdict', checkedAt: now })
}

function startPrompt (prev, trigger) {
  const facts = day.facts.filter(f => f.status === 'verified')
  const notebook = day.facts.filter(f => f.status === 'notebook')
  const doubtful = day.facts.filter(f => !['verified', 'notebook'].includes(f.status))
  const missing = Object.entries(st.readers).filter(([, r]) => !r.ok || r.missing?.length).map(([k, r]) => `${k}: ${r.ok ? `not connected for ${r.missing.join(', ')}` : r.error}`)
  const prevPart = prev ? [
    `Previous day (${prev.id}) notebook:`,
    `- board: now "${prev.state?.now || ''}"; next ${JSON.stringify(prev.state?.next || [])}; waiting ${JSON.stringify(prev.state?.waiting || [])}`,
    ...(prev.tasks || []).map(t => `- task ${t.id} "${t.title}": ${t.status}${t.result?.summary ? ` (${t.result.summary.slice(0, 160)})` : ''}`),
    ...(prev.drafts || []).filter(d => d.status === 'waiting').map(d => `- draft never sent: ${d.title}`),
    ...(prev.journal || []).slice(-12).map(j => `- journal: ${j.text}`),
    prev.wrapup ? `- wrap-up: ${JSON.stringify(prev.wrapup)}` : `- It has no wrap-up yet: first call write_wrapup with day "${prev.id}" from this notebook.`
  ].join('\n') : 'No previous day: this is the first one.'
  return `${MARK} · start of day, ${label(day.id)} (${trigger === 'laptop' ? 'the laptop was opened' : trigger === 'app' ? 'the user opened Agent Hub' : trigger === 'manual' ? 'the user asked to start' : 'Agent Hub started'} at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})

Facts (read by code from their sources just now):
${facts.map(factLine).join('\n') || '- none'}

${notebook.length ? `From yesterday's notebook (Agent Hub's own record, may be out of date; check one before relying on it):\n${notebook.map(factLine).join('\n')}\n\n` : ''}${doubtful.length ? `Not verified, do not present as true:\n${doubtful.map(factLine).join('\n')}\n\n` : ''}${missing.length ? `Readers not available: ${missing.join('; ')}\n\n` : ''}${prevPart}

Now plan the day: call set_plan (the order of the day, what needs the user, the standup), then propose_task for each item a builder should take, in the order it should run (order 1 first), each with a triage note in instructions. They become task chats when the user taps Approve plan. Review comments on the user's PRs and ai-ready tickets already start by themselves: do not propose those. Then set_state, and draft the PPL start of day. End with one short line.`
}

async function runDay (trigger, prev) {
  try {
    stage('gathering')
    const facts = await readAll(prev)
    day.facts = facts
    changed()
    // Facts are read by code straight from Jira, Bitbucket, git and PPL, so they are exact and need no verifier.
    // Yesterday's notebook is Agent Hub's own record: labelled as such, not re-checked. (cfg.verify: true brings back
    // the verifier for agent-read facts, e.g. Jira through the connector when there is no token.)
    if (cfg.verify) await verify(facts)
    for (const f of facts) if (f.status === 'pending') Object.assign(f, f.origin === 'notebook' ? { status: 'notebook', note: "yesterday's notebook, not re-checked" } : { status: 'unverified', note: 'read by an agent, not re-checked' })
    changed()
    stage('planning')
    const chatId = await ensureBrainChat()
    const done = waitFor(chatId, 'set_plan')
    agent.send(chatId, startPrompt(prev, trigger))
    await done
    stage('ready')
    const proposed = day.tasks.filter(t => t.status === 'proposed').length
    notify({ title: 'Start of day ready', body: `${day.plan.summary}${proposed ? ` ${proposed} task${proposed === 1 ? '' : 's'} waiting for your Go.` : ''}`, chatId })
    // green PRs with a live preview get checked against their ticket before QA sees them
    for (const f of day.facts) {
      const m = f.meta || {}
      if (f.kind === 'pr' && m.pipeline?.state === 'SUCCESSFUL' && m.previewUp) queueCheck({ pr: m.pr, title: f.title, branch: m.branch, preview: m.preview, build: m.pipeline.build, url: f.url })
    }
  } catch (e) {
    day.error = e.message
    stage('failed')
    notify({ title: 'Start of day failed', body: e.message })
  }
}

export async function startDay (trigger = 'manual') {
  if (!st.enabled) throw Object.assign(new Error('Turn the Brain on first'), { status: 400 })
  if (starting) return status()
  starting = true
  try {
    const now = Date.now()
    const today = dateOf(now)
    let prev
    if (day && day.id === today) {
      // same day again (asked by hand): gather and plan afresh. Work already approved or done stays;
      // proposals and unsent drafts from the old plan are replaced by the new plan's.
      prev = day.prevId ? loadDay(day.prevId) : null
      for (const t of day.tasks) if (['proposed', 'proposed-later'].includes(t.status)) t.status = 'superseded'
      for (const d of day.drafts) if (d.status === 'waiting') d.status = 'superseded'
      Object.assign(day, { trigger, restartedAt: now, error: '' })
    } else {
      prev = day
      day = { id: today, prevId: prev?.id || null, startedAt: now, trigger, stage: 'gathering', facts: [], plan: null, tasks: [], drafts: [], state: { now: '', next: [], waiting: [] }, journal: [], go: 0, brainChatId: null, wrapup: null }
      st.dayId = today
    }
    changed()
    learnBatch() // review comments left from yesterday, if it was never wrapped up
    runDay(trigger, prev).finally(() => { starting = false; flush() })
  } catch (e) {
    starting = false
    throw e
  }
  return status()
}

// Presence: the user is here. A new day starts on the first sign of them on a new date after a break.
export function touch (source) {
  const now = Date.now()
  const gap = now - (st.lastActivity || 0)
  if (gap > 60e3) { st.lastActivity = now; save('brain/state.json', st) }
  if (!st.enabled || starting) return
  const newDate = !day || day.id !== dateOf(now)
  if (newDate && (!day || gap >= cfg.newDayAfterHours * 3600e3 || source === 'laptop')) {
    startDay(source).catch(e => console.error('brain: start of day failed:', e.message))
  }
}

export function setEnabled (on) {
  st.enabled = !!on
  changed()
  if (on && (!day || day.id !== dateOf(Date.now()))) startDay('manual').catch(e => console.error('brain:', e.message))
  return status()
}

// What the wrap-up is written from, as it is now: today's task chats, and the user's Jira tickets that changed today.
// Jira is the truth for a ticket's status: the user often finishes or applies something by hand, after a task's summary
// or the morning's facts were written ("the script is ready, not applied yet").
async function wrapFacts () {
  const open = tasks.status().tasks.filter(t => !['closed'].includes(t.status) && (t.status !== 'done' || (t.doneAt || 0) > day.startedAt))
  const chats = open.map(t => `- ${t.title}: ${t.status}${t.commits?.length ? `, committed ${t.commits.map(c => c.sha).join(', ')}` : ''}${t.pr ? `, PR #${t.pr}` : ''}${t.result?.summary ? ` (${t.result.summary.slice(0, 160)})` : ''}`).join('\n') || '- none'
  let now = ''
  if (jira.hasToken()) {
    try {
      const issues = await jira.search(`assignee = "${config.jira.accountId}" AND updated >= "${dateOf(day.startedAt)}" ORDER BY updated DESC`, ['summary', 'status'], 50)
      now = issues.map(i => `- ${i.key} ${i.fields.summary}: ${i.fields.status?.name}`).join('\n') || '- none changed today'
    } catch (e) { now = `- Jira could not be read: ${e.message}` }
  }
  return `Today's task chats:\n${chats}${now ? `\n\nThe user's Jira tickets that changed today, as Jira shows them now. Jira is the truth for a ticket's status: a ticket Jira shows done or moved on is done or moved on, whatever a task's summary or the morning's facts said.\n${now}` : ''}`
}

export const wrapFactsForTests = () => wrapFacts()

export async function wrapUp () {
  if (!day?.brainChatId) throw Object.assign(new Error('There is no day to wrap up yet'), { status: 400 })
  const facts = await wrapFacts()
  stage('wrapping')
  agent.send(day.brainChatId, `${MARK} · wrap up the day\n\nThe user is finishing. ${facts}\n\nCall write_wrapup for today: done, in progress, blocked, promises the user made, and what tomorrow should start with. Draft the PPL end of day (ppl-day, kind end) and any Jira worklog the rules call for. Then end with a two-line summary.`)
  learnBatch() // the day's review comments, all at once
  return status()
}

// Update: the wrap-up was written from what the Brain knew then; the user finished or changed things since. The
// Brain writes it again from Jira and the task chats as they are now. It replaces the old one (tomorrow starts from
// it) and the unsent PPL end of day; a posted one is not posted again. The day stays wrapped up meanwhile:
// updatingAt shows the update on its way, until write_wrapup, for 10 minutes at most.
export async function updateWrapUp () {
  if (!day?.brainChatId || !day.wrapup) throw Object.assign(new Error('Today has no wrap-up yet: tap Wrap up first'), { status: 400 })
  if (['gathering', 'verifying', 'planning', 'wrapping'].includes(day.stage)) throw Object.assign(new Error('The Brain is busy with the day: try again in a minute'), { status: 409 })
  if (day.updatingAt && Date.now() - day.updatingAt < 10 * 60e3) return status()
  const facts = await wrapFacts()
  const posted = day.drafts.find(x => x.type === 'ppl-day' && x.target?.kind === 'end' && x.status === 'sent')
  const at = ts => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  day.updatingAt = Date.now()
  changed()
  agent.send(day.brainChatId, `${MARK} · update the wrap-up\n\nThe user says today's wrap-up is out of date: they finished or changed things since you wrote it at ${at(day.wrapup.at)}. ${facts}\n\nYour wrap-up so far:\n${JSON.stringify({ done: day.wrapup.done, inProgress: day.wrapup.inProgress, blocked: day.wrapup.blocked, promises: day.wrapup.promises, tomorrow: day.wrapup.tomorrow })}\n\nCall write_wrapup for today again with the corrected lists: it replaces the earlier one, and tomorrow starts from it. ${posted ? `The PPL end of day was already posted at ${at(posted.sentAt)}: do not draft another, and name in your summary what it got wrong.` : 'Draft the PPL end of day again (ppl-day, kind end): it replaces the unsent one.'} Then end with two lines: what changed.`)
  return status()
}

// ---------- tasks: Go, then one builder at a time ----------

let working = null
let pumpTimer
const LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|limit · resets|overloaded/i

export function go (taskIds) {
  if (!day) throw Object.assign(new Error('No day yet'), { status: 400 })
  const pick = t => ['proposed', 'proposed-later'].includes(t.status) && (!taskIds || taskIds.includes(t.id))
  const n = day.tasks.filter(pick).map(t => { t.status = 'approved'; t.approvedAt = Date.now(); return t }).length
  day.go ||= Date.now()
  if (n) journal(`The user approved ${n} task${n === 1 ? '' : 's'}.`)
  changed()
  pump()
  return status()
}

// Drop a task the user no longer wants; a running one is stopped (its worktree stays, nothing was pushed).
export function dropTask (id, reason = '') {
  const t = day?.tasks.find(x => x.id === id)
  // a builder that stopped with a question, or got blocked or failed, can be closed too, or it waits in Needs you forever
  if (!t || !['proposed', 'proposed-later', 'approved', 'running', 'checking', 'question', 'blocked', 'failed'].includes(t.status)) throw Object.assign(new Error('That task cannot be dropped now'), { status: 409 })
  const wasRunning = ['running', 'checking'].includes(t.status)
  const wasStopped = ['question', 'blocked', 'failed'].includes(t.status)
  t.status = 'dropped'
  t.dropReason = reason
  if (wasRunning) for (const id of [t.chatId, t.checkerChatId]) if (id) agent.stop(id)
  const verb = wasRunning ? 'stopped' : wasStopped ? 'closed' : 'dropped'
  journal(`The user ${verb} "${t.title}"${reason ? `: ${reason}` : ''}.`)
  event(`The user ${verb} task ${t.id} "${t.title}".${reason ? ` Their reason: "${reason}".` : ''} Do not propose it again unless they ask${reason ? ', and call add_lesson with what this teaches you' : ''}.`)
  return status()
}

// ---------- preview checks: a QA agent tries each green preview against its ticket ----------

const qaQueue = []
let qaWorking = null

function queueCheck (c) {
  const p = cfg.previewChecks
  if (!p?.enabled || !st.enabled || !day || !c.preview || !c.build) return
  if (st.checked[c.pr] === c.build || qaQueue.some(q => q.pr === c.pr && q.build === c.build) || qaWorking?.pr === c.pr) return
  if ((day.checks || []).length + qaQueue.length >= p.maxPerDay) return
  qaQueue.push(c)
  setTimeout(runChecks, 2000)
}

async function runChecks () {
  if (qaWorking || !qaQueue.length || !day) return
  const c = qaQueue.shift()
  qaWorking = { pr: c.pr, title: c.title }
  st.checked[c.pr] = c.build
  const ticket = (c.branch || '').match(new RegExp(config.pipelineWatch.ticketPattern))?.[0]?.toUpperCase() || ''
  const check = { id: `q-${Math.random().toString(36).slice(2, 8)}`, pr: c.pr, title: c.title, url: c.url, preview: c.preview, build: c.build, ticket, status: 'running', at: Date.now() }
  ;(day.checks ||= []).push(check)
  changed()
  try {
    const r = await runRole({
      kind: 'brain-qa', title: `QA · #${c.pr} preview`, model: cfg.models.qa, want: 'submit_qa',
      onChat: ch => { check.chatId = ch.id; changed() },
      prompt: `Check the preview of PR #${c.pr} (${c.title}) before the QA team does.\nPreview: ${c.preview} (pipeline #${c.build} passed)\nTicket: ${ticket ? `${ticket} (${config.jira.site}/browse/${ticket})` : 'none found in the branch name; use the PR title'}\nPR: ${c.url}\n\nRead the ticket, check every requirement on the preview in a browser, then call submit_qa.`
    })
    Object.assign(check, { status: r.result.blocked ? 'blocked' : r.result.pass ? 'passed' : 'failed', ...r.result, finishedAt: Date.now() })
    // the preview misses the ticket although the PR got through review: what should have caught it?
    if (check.status === 'failed') learn({ source: 'qa', title: `Preview check failed on #${c.pr} ${ticket}`.trim(), key: `qa:${c.pr}:${c.build}`, qa: check, pr: c.pr, branch: c.branch })
    event(`Preview check of #${c.pr} ${ticket} on pipeline #${c.build}: ${check.status.toUpperCase()}. ${r.result.summary}${r.result.blocked ? ` Blocked: ${r.result.blocked}` : ''}\n${r.result.criteria.map(x => `${x.met ? '✓' : '✗'} ${x.text}: ${x.evidence}`).join('\n')}`)
  } catch (e) {
    Object.assign(check, { status: 'blocked', blocked: e.message, finishedAt: Date.now() })
  } finally {
    qaWorking = null
    changed()
    setTimeout(runChecks, 1000)
  }
}

// the pipeline watcher says a PR just went green with its preview up
agent.hooks.on('preview_ready', c => queueCheck(c))

// ---------- learning: a mistake that got past us becomes a lesson, so the next review catches it ----------
// Sources: a reviewer's comment on one of the user's PRs (PR watcher, or the history on request), a failed
// check of a builder's work, a failed preview check, and mistakes the Brain hears about (report_mistake).
// One learner runs at a time; it reads the code, and adds or reinforces lessons (lessons.js).

export function learn (job) {
  if (cfg.learn === false) return
  if (learnWorking?.key === job.key || learnQueue.some(j => j.key === job.key)) return
  learnQueue.push(job)
  changed()
  setTimeout(runLearner, 2000)
}

const reviewJob = j => ({
  source: 'review',
  key: `review:${j.pr}:${j.comments.map(c => c.id).join(',')}`,
  title: `${[...new Set(j.comments.map(c => c.author.split(' ')[0]))].join(' & ')}'s review on #${j.pr}`,
  ...j,
  commentIds: j.comments.map(c => c.id)
})

// the PR watcher saw new comments by others on the user's PRs
// Review comments are learned once a day (at wrap-up, or the next start of day), not one learner run per comment.
agent.hooks.on('review_comments', j => {
  const comments = j.comments.filter(c => !L.wasLearned(c.id))
  if (!comments.length) return
  st.learnLater = [...(st.learnLater || []), { ...j, comments }].slice(-40)
  save('brain/state.json', st)
})
function learnBatch () {
  const jobs = st.learnLater || []
  st.learnLater = []
  // one learner job per PR, with all its comments together
  const byPr = new Map()
  for (const j of jobs) {
    const all = [...(byPr.get(j.pr)?.comments || []), ...j.comments]
    byPr.set(j.pr, { ...j, comments: all.filter((c, i) => all.findIndex(x => x.id === c.id) === i && !L.wasLearned(c.id)) })
  }
  for (const j of byPr.values()) if (j.comments.length) learn(reviewJob(j))
  changed()
}

// Reviews from before the learner existed (or while it was off): the user's PRs updated in the last `days`.
export async function learnFromHistory ({ days = 30, maxPrs = 8 } = {}) {
  const bb = await bitbucket.connect(repo)
  const since = `${new Date(Date.now() - days * 864e5).toISOString().slice(0, 10)}T00:00:00+00:00`
  let queued = 0
  for (const pr of await bb.myPullRequests(since)) {
    if (queued >= maxPrs) break
    const all = await bb.comments(pr.id)
    const byId = new Map(all.map(c => [c.id, c]))
    const comments = all.map(c => reviewComment(c, byId, bb.me)).filter(c => c && !L.wasLearned(c.id)).slice(-15)
    if (!comments.length) continue
    learn(reviewJob({ pr: pr.id, prTitle: pr.title, url: pr.links?.html?.href, branch: pr.source?.branch?.name, state: pr.state, slug: bb.slug, comments }))
    queued++
  }
  if (day) journal(`Learner: queued the reviews of ${queued} PR${queued === 1 ? '' : 's'} from the last ${days} days.`)
  return { queued, ...status() }
}

// Review a diff before the team's reviewers do: the lean reviewer, with the review lessons. cwd is a checkout of the
// head; base is the commit to diff against. Returns { chat, result: { findings, lessons, summary } }.
export function reviewDiff ({ cwd, base, title = 'PR', model, description = '' }) {
  const ticket = (title.match(/\bfm-\d+\b/i) || [])[0]?.toUpperCase()
  return runRole({
    kind: 'brain-reviewer', title: `Reviewer · ${title}`.slice(0, 80), model: model || cfg.models.checker, want: 'submit_review', cwd,
    prompt: `Review this pull request before the team's reviewers see it: ${title}\n${ticket ? `Ticket: ${ticket} (${config.jira.site}/browse/${ticket})\n` : ''}${description ? `PR description:\n${description}\n` : ''}The changes are \`git diff ${base} HEAD\` in this checkout (start with \`git diff --stat ${base} HEAD\`). Follow the review steps in your instructions, then call submit_review.`
  })
}

// Builder tasks of the last two weeks that worked on this PR or pushed to this branch: their checker may have missed it.
function tasksOn (pr, branch) {
  const out = []
  for (let i = 0; i < 14; i++) {
    const d = loadDay(dateOf(Date.now() - i * 864e5))
    const pushedTo = new Set((d?.drafts || []).filter(x => x.type === 'git-push' && x.status === 'sent' && x.target?.branch === branch).map(x => x.target.taskId))
    for (const t of d?.tasks || []) {
      if (!t.result || !((pr && t.pr === pr) || (branch && t.branch === branch) || pushedTo.has(t.id))) continue
      out.push(`${t.id} "${t.title}" (checker ${t.check ? (t.check.pass ? 'passed it' : 'failed it') : 'did not run'}${t.result.commits?.length ? `; commits ${t.result.commits.join(', ')}` : ''})`)
    }
  }
  return out
}

function findTask (id) {
  for (let i = 0; i < 14; i++) {
    const t = loadDay(dateOf(Date.now() - i * 864e5))?.tasks?.find(x => x.id === id)
    if (t) return t
  }
  return null
}

const unmet = list =>(list || []).filter(x => !x.met).map(x => `- ${x.text}: ${x.evidence}`).join('\n') || '(none listed)'
function learnPrompt (job) {
  let body
  if (job.source === 'review') {
    const tasks = tasksOn(job.pr, job.branch)
    body = `Reviewer comments on the user's PR #${job.pr} "${job.prTitle}" (${job.url}), branch ${job.branch || 'unknown'}, now ${job.state || 'OPEN'}, in ${job.slug}.\n` +
      (tasks.length
        ? `Agent Hub builders worked on this PR: ${tasks.join('; ')}. If the commented code came from their commits (git log/blame), the checker missed it: missedBy checker.`
        : 'No Agent Hub builder worked on this PR, so the code is the user\'s or their ai-developer agent\'s, and its self-review missed it: missedBy self-review.') +
      `\n\n${job.comments.map(c => `--- ${c.author}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''}${c.parent ? `, replying to ${c.parent.author}: "${c.parent.text}"` : ''} · ${c.url}\n${c.text}`).join('\n\n')}`
  } else if (job.source === 'checker') {
    const t = job.task
    body = `The checker failed builder task ${t.id} "${t.title}"${t.ticket ? ` (${t.ticket})` : ''}. The builder's worktree: ${t.worktree}${job.builder.commits?.length ? `, commits ${job.builder.commits.join(', ')}` : ''}.\nBuilder's summary: ${job.builder.summary}\nUnmet:\n${unmet(job.check.criteria)}` +
      `${job.broken.length ? `\nLessons the builder broke (reinforce them): ${job.broken.map(x => `[${x.id}] ${x.evidence}`).join('; ')}` : ''}${job.check.notes ? `\nChecker's notes: ${job.check.notes}` : ''}\n\n` +
      'The checker caught this in time. Learn only what builders should do differently in general (for: builder); skip what is specific to this task, and skip it when the checker looks wrong.'
  } else if (job.source === 'qa') {
    const q = job.qa
    body = `The preview check failed for PR #${job.pr} ${q.ticket || ''} on ${q.preview} (pipeline #${q.build}), after the PR went through review. ${q.url}\nSummary: ${q.summary}\nUnmet requirements:\n${unmet(q.criteria)}\n\n` +
      'First confirm in the code (the PR diff) that the preview really misses the requirement; the QA agent can be wrong. Then learn what the builder, the checker or the self-review should have caught, or what the preview QA should keep trying.'
  } else {
    const r = job.report
    body = `The Brain reports a mistake that got through: ${r.title}\n${r.what}${r.url ? `\nSource: ${r.url}` : ''}${r.pr ? `\nPR #${r.pr}` : ''}${r.branch ? ` (branch ${r.branch})` : ''}${r.ticket ? `\nTicket ${r.ticket}` : ''}${r.taskId ? `\nBuilder task ${r.taskId}${(t => t ? ` "${t.title}", worktree ${t.worktree}${t.result?.commits?.length ? `, commits ${t.result.commits.join(', ')}` : ''}, checker ${t.check ? (t.check.pass ? 'passed it' : 'failed it') : 'did not run'}` : ' (not found)')(findTask(r.taskId))}` : ''}`
  }
  const known = L.all().filter(l => l.for.some(r => r !== 'brain'))
  return `${body}\n\nExisting lessons (reinforce one by its id instead of adding a duplicate):\n${known.length ? known.map(l => `- [${l.id}] for ${l.for.join(', ')}${l.area ? ` (${l.area})` : ''}: ${l.text}`).join('\n') : '(none yet)'}\n\nThis checkout is ${repo.path}. Call submit_lessons.`
}

async function runLearner () {
  if (learnWorking || !learnQueue.length) return
  const job = learnQueue.shift()
  learnWorking = { key: job.key, title: job.title, at: Date.now() }
  changed()
  const run = { title: job.title, source: job.source, url: job.url || job.qa?.url || job.report?.url || '' }
  try {
    const r = await runRole({
      kind: 'brain-learner', title: `Learner · ${job.title}`.slice(0, 80), model: cfg.models.learner || cfg.models.brain, want: 'submit_lessons', cwd: repo.path,
      onChat: ch => { learnWorking.chatId = ch.id; changed() },
      prompt: learnPrompt(job)
    })
    const added = []
    const again = []
    for (const x of r.result.lessons) {
      const fields = { text: x.text, for: x.for, why: x.why, url: x.url || run.url, area: x.area || '', missedBy: x.missedBy || '', origin: job.source }
      if (x.action === 'reinforce' && x.id && L.reinforce(x.id, fields)) again.push(x.text)
      else (L.add(fields).added ? added : again).push(x.text)
    }
    Object.assign(run, { chatId: r.chat.id, added, again, skipped: r.result.skipped || [], notes: r.result.notes || '' })
    L.noteRun(run, job.commentIds || [])
    if (added.length || again.length) {
      notify({ title: `Learned: ${job.title}`.slice(0, 60), body: [...added, ...again.map(t => `Again: ${t}`)].join(' · ').slice(0, 240), chatId: r.chat.id })
      if (day) journal(`Learner, ${job.title}: ${added.length} new lesson${added.length === 1 ? '' : 's'}${again.length ? `, ${again.length} came up again` : ''}.`)
    }
  } catch (e) {
    // the comments stay unlearned, so "Learn from past reviews" picks them up again
    L.noteRun({ ...run, chatId: learnWorking.chatId, error: e.message })
  } finally {
    learnWorking = null
    changed()
    setTimeout(runLearner, 1000)
  }
}

// ---------- the standup, posted only when the user taps Post ----------

// target: a Google Chat space link (…/room/AAAA or …/space/AAAA) or an email for a direct message
function standupTarget (target) {
  const t = String(target || '').trim()
  if (!t) return null
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t)) return { email: t, label: t }
  const id = t.match(/(?:room|space|spaces)[/:]([A-Za-z0-9_-]{6,})/)?.[1] || (/^[A-Za-z0-9_-]{8,}$/.test(t) ? t : '')
  if (!id) throw Object.assign(new Error('Paste the Google Chat space link (it has /room/ or /space/ in it) or an email address'), { status: 400 })
  return { space: `spaces/${id}`, label: `Chat space ${id}` }
}

export async function postStandup (text, target) {
  if (!day?.plan) throw Object.assign(new Error('There is no standup yet'), { status: 400 })
  const to = target ? standupTarget(target) : st.standup
  if (!to) throw Object.assign(new Error('Choose where to post the standup first'), { status: 400 })
  const body = String(text || day.plan.standup || '').trim()
  if (!body) throw Object.assign(new Error('The standup is empty'), { status: 400 })
  const g = await import('../../mcp/gchat.js')
  try {
    if (to.space) await g.sendToSpace(to.space, body)
    else await g.sendDirectMessage(to.email, body)
  } catch (e) {
    throw Object.assign(new Error(`Not posted: ${e.message}`), { status: 502 })
  }
  st.standup = to
  const edited = body !== day.plan.standup
  day.plan.standup = body
  day.standupPostedAt = Date.now()
  append('audit.jsonl', { ts: Date.now(), chatId: day.brainChatId, tool: 'Post standup (you)', input: `${to.label}: ${body}`.slice(0, 2000), decision: 'user-send' })
  event(`The user posted the standup to ${to.label}${edited ? ' after editing it. What they sent:\n' + body : '.'}`)
  changed()
  return status()
}

// ---------- worktree clean-up, only the ones the user ticks ----------

export async function removeWorktrees (paths) {
  const picked = (day?.cleanup || []).filter(c => paths.includes(c.path))
  if (!picked.length) throw Object.assign(new Error('None of those worktrees are on the clean-up list'), { status: 400 })
  const done = []
  const failed = []
  for (const c of picked) {
    try {
      await git.removeWorktree(repo, c.path, c.force)
      done.push(c)
    } catch (e) {
      failed.push(`${c.branch}: ${e.message.split('\n')[0]}`)
    }
  }
  await git.prune(repo).catch(() => {})
  day.cleanup = day.cleanup.filter(c => !done.includes(c))
  append('audit.jsonl', { ts: Date.now(), chatId: day.brainChatId, tool: 'Remove worktrees (you)', input: done.map(c => c.path).join(', ').slice(0, 2000), decision: 'user-send' })
  journal(`The user removed ${done.length} worktree${done.length === 1 ? '' : 's'}${failed.length ? `; ${failed.length} could not be removed` : ''}.`)
  changed()
  if (failed.length) throw Object.assign(new Error(`Removed ${done.length}. Could not remove: ${failed.join('; ')}`), { status: 502 })
  return status()
}

// Approve plan: each approved item becomes a task chat in tasks.js, in the plan's order, with the Brain's triage note as
// its brief. (The old builder + checker pipeline below this function is no longer used.)
function pump () {
  if (!day?.go) return
  const approved = day.tasks.filter(t => t.status === 'approved').sort((a, b) => (a.order ?? 99) - (b.order ?? 99))
  for (const t of approved) {
    try {
      const k = tasks.fromPlan({
        ticket: t.kind === 'review-fix' ? undefined : t.ticket, pr: t.pr, branch: t.branch, title: t.title,
        mode: t.kind === 'investigate' ? 'investigate' : 'build', order: t.order ?? 99, planId: t.id,
        brief: [t.instructions, t.acceptance?.length && `Done when:\n${t.acceptance.map(x => `- ${x}`).join('\n')}`].filter(Boolean).join('\n')
      })
      Object.assign(t, { status: 'started', taskRef: k.id, startedAt: Date.now() })
    } catch (e) {
      Object.assign(t, { status: 'failed', error: e.message })
    }
  }
  if (approved.length) { journal(`${approved.length} planned item${approved.length === 1 ? '' : 's'} handed to task chats.`); changed() }
}

async function oldPump () {
  if (working || !day?.go) return
  const done = day.tasks.filter(t => ['done', 'failed', 'question', 'blocked'].includes(t.status)).length
  const waiting = day.tasks.filter(x => x.status === 'approved')
  const t = waiting.find(x => !x.notBefore || x.notBefore <= Date.now())
  if (!t) {
    // only tasks paused by a usage limit are left: come back when the first one may run
    const next = Math.min(...waiting.map(x => x.notBefore || Infinity))
    if (Number.isFinite(next)) { clearTimeout(pumpTimer); pumpTimer = setTimeout(pump, Math.max(5e3, next - Date.now())) }
    return
  }
  if (done >= cfg.maxTasksPerDay) return journal(`Reached ${cfg.maxTasksPerDay} builder tasks today; the rest wait.`)
  working = { taskId: t.id, title: t.title, phase: 'building' }
  t.status = 'running'
  t.startedAt = Date.now()
  changed()
  try {
    const b = await runRole({
      kind: 'brain-builder', title: `Builder · ${t.title}`.slice(0, 80), model: cfg.models.builder, want: 'report_result', worktree: true,
      branch: t.branch, permissionMode: 'auto', meta: { taskId: t.id },
      onChat: c => { t.chatId = c.id; t.worktree = c.cwd; working.chatId = c.id; changed() },
      prompt: `Task ${t.id}: ${t.title}\n\nKind: ${t.kind}${t.pr ? `\nPR: #${t.pr}` : ''}${t.ticket ? `\nTicket: ${t.ticket} (${config.jira.site}/browse/${t.ticket})` : ''}${t.branch ? `\nThis worktree is on the PR's source branch ${t.branch}; commit here.` : `\nThis worktree is a new branch from ${repo.remote}/${repo.baseBranch}; commit here.`}\n\nInstructions:\n${t.instructions}\n\nAcceptance criteria:\n${t.acceptance.map(a => `- ${a}`).join('\n')}\n\nWhen you are done, or blocked, or need a decision, call report_result.`
    }).catch(e => ({ error: e }))
    if (t.status === 'dropped') return // the user stopped it
    if (b.error) throw b.error
    Object.assign(t, { chatId: b.chat.id, result: b.result, worktree: b.chat.cwd })
    if (b.result.status !== 'done') {
      t.status = b.result.status
      event(`Builder for task ${t.id} "${t.title}" stopped: ${b.result.status}. ${b.result.summary}${b.result.question ? `\nQuestion: ${b.result.question}` : ''}`)
      return
    }
    working.phase = 'checking'
    t.status = 'checking'
    changed()
    const c = await runRole({
      kind: 'brain-checker', title: `Checker · ${t.title}`.slice(0, 80), model: cfg.models.checker, want: 'submit_check', cwd: b.chat.cwd, meta: { taskId: t.id },
      onChat: ch => { t.checkerChatId = ch.id; changed() },
      prompt: `Check the builder's work for task ${t.id}: ${t.title}\nBase: ${t.branch ? `${repo.remote}/${t.branch}` : `${repo.remote}/${repo.baseBranch}`} (compare HEAD with it)\nBuilder's summary: ${b.result.summary}\n\nAcceptance criteria:\n${t.acceptance.map(a => `- ${a}`).join('\n')}\n\nAlso check the diff against the review lessons in your instructions that apply to the changed files. Call submit_check.`
    }).catch(e => ({ error: e }))
    if (t.status === 'dropped') return
    if (c.error) throw c.error
    // a lesson the diff breaks fails the check, whatever the checker said; each one it found counts as caught
    const broken = (c.result.lessons || []).filter(x => x.broken && L.all().some(l => l.id === x.id))
    L.caught(broken.map(x => x.id))
    if (broken.length) c.result.pass = false
    Object.assign(t, { check: c.result, checkerChatId: c.chat.id, status: c.result.pass ? 'done' : 'failed', finishedAt: Date.now() })
    // the builder made a mistake the checker caught: maybe a lesson for builders
    if (!c.result.pass) learn({ source: 'checker', title: `Checker failed ${t.id}: ${t.title}`.slice(0, 100), key: `checker:${t.id}:${t.finishedAt}`, task: t, builder: b.result, check: c.result, broken })
    event(`Task ${t.id} "${t.title}" finished.\nBuilder: ${b.result.summary}${b.result.commits?.length ? `\nCommits: ${b.result.commits.join('; ')}` : ''}\nChecker: ${c.result.pass ? 'pass' : 'FAIL'}. ${c.result.criteria.map(x => `${x.met ? '✓' : '✗'} ${x.text}`).join(' · ')}${broken.length ? `\nRepeats a review lesson: ${broken.map(x => `${L.all().find(l => l.id === x.id)?.text} (${x.evidence})`).join('; ')}` : ''}${c.result.notes ? `\n${c.result.notes}` : ''}\nWorktree: ${b.chat.cwd}${t.branch ? ` (local branch tracking ${t.branch})` : ''}\nIf it should go out, draft it (git-push with target.taskId "${t.id}", then a reply or PR); the user decides.`)
  } catch (e) {
    if (t.status === 'dropped') {
      // the user stopped it
    } else if (LIMIT.test(e.message) && (t.limitRetries || 0) < 3) {
      // the Claude account ran out (cswap switches when another has room): wait and start over, don't fail
      t.limitRetries = (t.limitRetries || 0) + 1
      Object.assign(t, { status: 'approved', chatId: undefined, checkerChatId: undefined, notBefore: Date.now() + 20 * 60e3, note: `Paused at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: the Claude account hit its usage limit. Trying again in 20 minutes.` })
      journal(`"${t.title}" paused: usage limit reached (${e.message.slice(0, 120)}). Retry ${t.limitRetries} of 3 in 20 minutes.`)
    } else {
      t.status = 'failed'
      t.error = e.message
      // what the builder left behind, read from git, so nobody has to guess (or claims there is nothing)
      const left = t.worktree ? await git.leftovers(t.worktree, repo).then(l => {
        const ahead = Array.isArray(l.unpushed) ? l.unpushed : []
        return `\nIts worktree ${t.worktree} is still there: ${l.uncommitted ?? '?'} uncommitted file${l.uncommitted === 1 ? '' : 's'}, ${ahead.length} unpushed commit${ahead.length === 1 ? '' : 's'}${ahead.length ? ` (${ahead.join('; ')})` : ''}.`
      }).catch(() => `\nIts worktree ${t.worktree} could not be read.`) : ''
      Object.assign(t, { left: left.trim() })
      event(`Task ${t.id} "${t.title}" failed: ${e.message}${left}`)
    }
  } finally {
    working = null
    changed()
    setTimeout(pump, 1000)
  }
}

// ---------- events for the Brain (watchers, finished tasks, sends) ----------

const queue = []
let flushTimer
// low: routine news (a pipeline passed, a preview went up or down). It waits for the next real update, or at most
// lowEventMinutes, instead of waking the Brain by itself: each Brain turn re-reads its whole session.
let lowTimer
function event (text, { low = false } = {}) {
  queue.push({ ts: Date.now(), text, low })
  if (!low) {
    clearTimeout(flushTimer)
    flushTimer = setTimeout(flush, cfg.eventDelaySeconds * 1000)
  } else if (!lowTimer) {
    lowTimer = setTimeout(() => { lowTimer = null; flush() }, (cfg.lowEventMinutes || 30) * 60e3)
  }
  changed()
}

// A Brain session that has taken many updates starts fresh from the day's notebook: its context (up to 258K tokens
// measured) is re-read on every turn, which made the Brain the second-largest token user.
function freshBrainPrompt () {
  const s = day.state || {}
  const open = day.tasks.filter(t => !['dropped', 'superseded'].includes(t.status))
  return [
    'This is a fresh Brain session for today. The earlier one grew long, so it was closed to save tokens. Here is the day\'s notebook so far; carry on from it.',
    day.plan ? `Plan: ${day.plan.summary}` : '',
    `Board: Now: ${s.now || '-'} | Next: ${(s.next || []).join('; ') || '-'} | Waiting on: ${(s.waiting || []).join('; ') || '-'}`,
    open.length ? `Tasks:\n${open.map(t => `- ${t.id} [${t.status}] ${t.title}${t.result?.summary ? ` — ${t.result.summary.slice(0, 200)}` : ''}`).join('\n')}` : 'Tasks: none open',
    day.drafts.some(d => d.status === 'waiting') ? `Drafts waiting for the user:\n${day.drafts.filter(d => d.status === 'waiting').map(d => `- ${d.id} ${d.type}: ${d.title}`).join('\n')}` : '',
    (day.ready || []).length ? `Ready to merge: ${day.ready.map(r => `#${r.pr}`).join(', ')}` : '',
    `Journal (latest):\n${day.journal.slice(-15).map(j => `- ${j.text}`).join('\n')}`,
    `Task chats now:\n${tasks.status().tasks.filter(t => !['closed', 'done'].includes(t.status)).map(t => `- ${t.title}: ${t.status}${t.working ? ' (working)' : ''}${t.planOrder != null ? `, plan #${t.planOrder}` : ''}`).join('\n') || '- none'}`,
    `Facts of the morning:\n${day.facts.filter(f => f.status === 'verified').slice(0, 40).map(factLine).join('\n')}`
  ].filter(Boolean).join('\n\n')
}

async function flush () {
  if (!queue.length || !day?.brainChatId || !['ready', 'running', 'wrapped'].includes(day.stage)) return
  const chat = agent.getChat(day.brainChatId)
  if (chat && ['running', 'waiting'].includes(chat.status)) { flushTimer = setTimeout(flush, 30e3); return }
  const items = queue.splice(0)
  clearTimeout(lowTimer)
  lowTimer = null
  try {
    let head = ''
    if ((day.brainTurns || 0) >= (cfg.brainTurnsPerSession || 1)) {
      head = `${freshBrainPrompt()}\n\n---\n\n`
      const fresh = await agent.createChat({ title: `Brain · ${label(day.id)}`, repo: repo.name, model: cfg.models.brain, permissionMode: 'default', worktree: false, kind: 'brain', meta: { dayId: day.id, continues: day.brainChatId } })
      journal(`Started a fresh Brain session after ${day.brainTurns} updates, to keep each turn small.`)
      day.brainChatId = fresh.id
      day.brainTurns = 0
    }
    day.brainTurns = (day.brainTurns || 0) + 1
    changed()
    agent.send(day.brainChatId, `${head}${MARK} · ${items.length} update${items.length === 1 ? '' : 's'}\n\n${items.map(i => `[${new Date(i.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}] ${i.text}`).join('\n\n')}\n\nThese come straight from their sources (Bitbucket, the builders). Decide what changes: set_state, propose_task, draft, notify only if the user must know now.`)
    if (day.stage === 'ready' && day.go) stage('running')
  } catch (e) {
    queue.unshift(...items)
    notify({ title: 'Brain could not take updates', body: e.message })
  }
}

// Watchers report to the Brain instead of their own chats while it is on (one voice).
export function routeUpdate (key, text) {
  if (!st.enabled || !day) return false
  if (/· started watching/.test(text.split('\n')[0])) return true // the start of day already covers this
  const body = text.split('\n').slice(1).join('\n').trim()
  // routine pipeline news (passed, running, preview up or down, resumed by the watcher) waits for a real update
  const ROUTINE = /^- (Pipeline .+ (passed|is running)\.|Preview is live|Preview .+ is down|No preview|No pipeline yet|Pipeline .+ was halted .+ so I \*\*)/
  // Only what can change the plan wakes the Brain: a review decision or a merge (new comments start their own task
  // chats), and a pipeline that failed, stopped or got stuck. Routine news is left for tomorrow's facts.
  const keep = l => key === 'prwatch' ? /\b(approved|requested changes|withdrew their|was merged|was declined|was superseded)\b/.test(l)
    : key === 'pipewatch' ? l.startsWith('- ') && !ROUTINE.test(l) : true
  const news = body.split(/\n(?=### )/).map(sec => {
    const [head, ...lines] = sec.split('\n')
    const kept = lines.filter(keep)
    return kept.length ? [head, ...kept].join('\n') : ''
  }).filter(Boolean).join('\n\n')
  if (news) event(`From the ${key === 'prwatch' ? 'PR' : key === 'pipewatch' ? 'pipeline' : key} watcher:\n${news}`)
  return true
}
// tasks.js: a task that asks, is blocked, failed, is ready, or seems stuck; a new ticket assigned to the user
agent.hooks.on('task_event', e => { if (st.enabled && day) event(e.text, { low: !!e.low }) })
setRouter(routeUpdate)

// ---------- drafts: sent only when the user taps Send ----------

// unverified (ppl-day): post an office day without the laptop's location, after the user saw why it was refused
export async function sendDraft (id, text, { unverified = false } = {}) {
  const d = day?.drafts.find(x => x.id === id)
  if (!d) throw Object.assign(new Error('Draft not found'), { status: 404 })
  if (d.status !== 'waiting') throw Object.assign(new Error(`This draft was already ${d.status}`), { status: 409 })
  if (d.type === 'note') throw Object.assign(new Error('This draft is for you to copy; there is nothing to send'), { status: 400 })
  const original = d.text
  if (typeof text === 'string' && text.trim()) d.text = text
  d.status = 'sending'
  changed()
  try {
    let result = ''
    if (d.type === 'bitbucket-comment') {
      const bb = await bitbucket.connect(repo)
      result = (await bb.addComment(d.target.pr, d.text, d.target.parentCommentId))?.links?.html?.href || ''
    } else if (d.type === 'bitbucket-pr') {
      const bb = await bitbucket.connect(repo)
      result = (await bb.createPullRequest({ title: d.title, description: d.text, source: d.target.branch, destination: d.target.destination || repo.baseBranch }))?.links?.html?.href || ''
    } else if (d.type === 'git-push') {
      const t = day.tasks.find(x => x.id === d.target.taskId)
      if (!t?.worktree || !fs.existsSync(t.worktree)) throw new Error('The task\'s worktree is gone')
      result = await git.pushBranch(t.worktree, repo.remote, d.target.branch) || `pushed to ${d.target.branch}`
    } else if (d.type === 'git-commit-push') {
      // a retry after a failed push only pushes the commit already made
      const r = await git.commitAndPush(repo, { ...d.target, message: d.text, committed: d.committed }).catch(e => {
        if (e.committed) { d.committed = e.committed; changed() }
        throw e
      })
      result = `committed ${r.sha}${r.merged ? `, merged ${r.merged} new commit${r.merged === 1 ? '' : 's'} from ${repo.remote}/${d.target.branch}` : ''} and pushed to ${d.target.branch}`
    } else if (d.type === 'chat-dm') {
      const g = await import('../../mcp/gchat.js')
      result = await g.sendDirectMessage(d.target.email, d.text)
    } else if (d.type === 'ppl-day') {
      result = await ppl.post(d.target.kind, d.text, d.target.location, d.target.date, { unverified })
      ppl.check().catch(() => {})
    } else if (d.type === 'jira-worklog') {
      result = await jira.addWorklog(d.target.issue, d.target.timeSpent, d.target.started, d.text)
    }
    Object.assign(d, { status: 'sent', sentAt: Date.now(), result })
    append('audit.jsonl', { ts: Date.now(), chatId: day.brainChatId, tool: `Send ${d.type} (you)`, input: `${d.title}: ${d.text}`.slice(0, 2000), decision: 'user-send' })
    const edited = d.text !== original
    event(`The user sent draft ${d.id} (${d.type}) "${d.title}". ${result}${edited ? `\nThey edited it first. Your draft:\n${original.slice(0, 800)}\nWhat they sent:\n${d.text.slice(0, 800)}\nIf the edit shows a preference, call add_lesson.` : ''}`)
  } catch (e) {
    Object.assign(d, { status: 'waiting', error: e.message })
    changed()
    // 428: PPL's office location check said no; the page offers to post without the location
    throw Object.assign(new Error(`Not sent: ${e.message}`), { status: e.code === 'PPL_LOCATION' ? 428 : 502 })
  }
  changed()
  return status()
}

export function discardDraft (id, reason = '') {
  const d = day?.drafts.find(x => x.id === id)
  if (!d || d.status !== 'waiting') throw Object.assign(new Error('That draft is not waiting'), { status: 409 })
  d.status = 'discarded'
  d.discardReason = reason
  event(`The user discarded draft ${d.id} "${d.title}".${reason ? ` Their reason: "${reason}". Call add_lesson with what this teaches you.` : ''}`)
  return status()
}

// ---------- start-up: the server starting and the machine waking count as the user arriving ----------

// ---------- the Google scout: new Chat DMs and @mentions, all the time ----------
// Plain code, every few minutes, day or night (the user's decision, 2026-12-13): each new message goes straight to the
// answer agent (tasks.fromChat), which says what they want (a question, an issue, a feature or other) and drafts the
// reply the user sends from the task card. A bare acknowledgement ("ok", "thanks", 👍) goes nowhere. The Brain only
// hears of each message as low news it can plan around (tasks.fromChat), and the day's notebook keeps them as facts.
let scouting = false
const CHAT_FIRST_LOOKBACK = 24 * 36e5 // the first check looks back a day
const CHAT_MAX_LOOKBACK = 3 * 864e5 // after the laptop was off for days, three days at most
export async function scoutGoogle () {
  if (scouting || !cfg.google) return
  scouting = true
  const started = Date.now()
  const since = Math.max(st.googleSince || started - CHAT_FIRST_LOOKBACK, started - CHAT_MAX_LOOKBACK)
  try {
    const { facts, missing } = await readers.googleReader(since)
    // oldest first: a person's messages close together join into one question, in the order they wrote them
    const chats = facts.filter(f => /^chat-/.test(f.kind)).sort((a, b) => Date.parse(a.meta?.at) - Date.parse(b.meta?.at))
    let handed = 0
    for (const f of chats) {
      const m = f.meta || {}
      const t = tasks.fromChat({ text: m.text || f.detail || f.title, from: m.sender, space: m.space, message: m.message, thread: m.thread, dm: !!m.dm, spaceName: m.spaceName, url: f.url, at: m.at })
      if (t) handed++
    }
    st.readers.google = { at: Date.now(), ok: true, count: (st.readers.google?.count || 0) + chats.length, handed: (st.readers.google?.handed || 0) + handed, missing }
    st.googleSince = started
    if (day && chats.length) {
      const seen = new Set(day.facts.map(f => f.source))
      day.facts.push(...chats.filter(f => !seen.has(f.source)))
    }
  } catch (e) {
    st.readers.google = { ...st.readers.google, at: Date.now(), ok: false, error: e.message }
  } finally {
    scouting = false
    changed()
  }
}

// Install the base branch's node_modules ahead of time (deps.js), so a builder starts without a 10-minute npm ci.
// develop's install, then one for each open PR branch of the user's whose lock file differs (a PR stacked on an older
// branch does): a review-fix builder otherwise waits 10+ minutes for npm ci before it starts. One at a time, at most 3.
let prewarming = false
async function prewarm () {
  if (prewarming) return
  prewarming = true
  try {
    await deps.prewarm(repo, git.show).catch(e => console.warn('deps: prewarm:', e.message))
    const branches = [...new Set(Object.values(load('prwatch.json', {}).prs || {}).map(p => p.branch).filter(Boolean))]
    await git.fetchRemote(repo).catch(() => {})
    const seen = new Set()
    for (const b of branches) {
      const lock = await git.show(repo.path, `${repo.remote}/${b}:package-lock.json`).catch(() => null)
      if (!lock || seen.has(lock)) continue
      seen.add(lock)
      if (seen.size > 3) break
      await deps.prewarm(repo, git.show, `${repo.remote}/${b}`).catch(e => console.warn(`deps: prewarm ${b}:`, e.message))
    }
  } finally { prewarming = false }
}

const NEWS = [] // one-time notes to a running Brain; it now starts fresh for each update, so none are needed
const OLD_NEWS = [
  { id: 'commit-draft-2', text: 'You can get the user\'s own changes committed and pushed: call draft with type git-commit-push (target.branch = the branch checked out there, target.files = the changed or staged files, target.path if not the main checkout, text = the commit message in the team\'s format). When they tap Commit & push, Agent Hub commits exactly those files with the repo\'s hooks, merges the branch\'s new commits from origin if it is behind (like git pull; a conflict is undone and reported), and pushes. Do not give the user git commands for commit, pull or push any more. If a commit for #6094 FM-8312 is still waiting, draft it now.' }
]
export function startBrain () {
  setTimeout(prewarm, 60e3)
  setInterval(prewarm, 6 * 3600e3) // develop's lock file changes now and then
  // the evening wrap-up, once a day at cfg.wrapUpAt ("18:30"), if the day was planned and not wrapped up by hand
  setInterval(() => {
    const at = cfg.wrapUpAt
    if (!at || !st.enabled || !day || day.id !== dateOf(Date.now()) || day.wrapup || day.autoWrapAt || !['ready', 'running'].includes(day.stage)) return
    if (new Date().toTimeString().slice(0, 5) < at) return
    day.autoWrapAt = Date.now()
    wrapUp().catch(e => console.error('brain: wrap-up failed:', e.message))
  }, 60e3)
  setTimeout(() => scoutGoogle().catch(() => {}), 90e3)
  setInterval(() => scoutGoogle().catch(() => {}), (cfg.googleEveryMinutes || 5) * 60e3)
  // know early when the PPL sign-in has expired, not only at the start of day
  const pplCheck = () => st.enabled && ppl.check().then(changed, () => {})
  setTimeout(pplCheck, 20e3)
  setInterval(pplCheck, 2 * 3600e3)
  setTimeout(() => touch('start'), 30e3) // give the network a moment after sign-in
  // A Brain session that has run all day keeps following what it said earlier ("git is blocked in my role") even after
  // its instructions change, so a new ability is announced once into the running session.
  setTimeout(() => {
    if (!day?.brainChatId) return
    const fresh = NEWS.filter(n => !(st.news || []).includes(n.id))
    if (!fresh.length) return
    st.news = [...(st.news || []), ...fresh.map(n => n.id)]
    event(`New in Agent Hub, replacing what you told the user earlier today:\n${fresh.map(n => `- ${n.text}`).join('\n')}`)
    changed()
  }, 40e3)
  let tick = Date.now()
  setInterval(() => {
    const now = Date.now()
    if (now - tick > 3 * 60e3) setTimeout(() => touch('wake'), 45e3) // the machine was asleep: give the network time to come back
    tick = now
  }, 30e3)
  if (day && ['gathering', 'verifying', 'planning'].includes(day.stage)) {
    // a plan written during this step means the day is ready; otherwise the step was cut off
    if (day.plan?.at >= (day.stageAt || 0) && day.stage === 'planning') { day.stage = 'ready'; day.error = '' } else { day.error = 'Agent Hub restarted during this step'; day.stage = 'failed' }
    changed()
  }
  // a task cut off by a restart goes back in the queue once (the user already approved it); twice means stop
  for (const t of day?.tasks || []) {
    if (!['running', 'checking'].includes(t.status)) continue
    t.restarts = (t.restarts || 0) + 1
    if (t.restarts > 1) Object.assign(t, { status: 'failed', error: 'Agent Hub restarted during this task twice' })
    else Object.assign(t, { status: 'approved', chatId: undefined, checkerChatId: undefined, note: 'Restarted from scratch after Agent Hub restarted' })
  }
  for (const c of day?.checks || []) if (c.status === 'running') Object.assign(c, { status: 'blocked', blocked: 'Agent Hub restarted during the check' })
  if (day) changed()
  // tasks the user already approved carry on after a restart
  if (day?.go && day.tasks.some(t => t.status === 'approved')) setTimeout(pump, 45e3)
}
