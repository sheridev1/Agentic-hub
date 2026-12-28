import { getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as bitbucket from './bitbucket.js'
import { config } from './config.js'
import { mcpServersFor } from './dbtools.js'
import * as deps from './deps.js'
import { MARK, readMessage } from './who.js'
import * as files from './files.js'
import * as git from './git.js'
import * as jira from './jira.js'
import { notify } from './notify.js'
import { append, load, save, tail } from './store.js'

export const httpError = (status, message) => Object.assign(new Error(message), { status })

export const bus = new EventEmitter()
bus.setMaxListeners(50)
const emit = (type, data) => bus.emit('event', { type, data })

let chats = load('chats.json', [])
for (const c of chats) if (c.status === 'running' || c.status === 'waiting') c.status = 'idle'
const persist = () => save('chats.json', chats)

export const isSource = file => !/\.md$|(^|[\\/])tests?[\\/]|\.(test|spec)\.[jt]s$/i.test(file)
// A code change counts only inside the chat's own folder (a QA helper script written to Temp is not one), and not
// for docs or tests.
const isCode = (file, cwd) => !!file && !!cwd && path.resolve(file).toLowerCase().startsWith(path.resolve(cwd).toLowerCase() + path.sep) &&
  isSource(file)
// Task chats get their last code change recomputed from the audit log at start-up: before 7 Dec, writes outside the
// worktree counted too, and the commit gate (tasks.js) refused reports over a change that never touched the code.
{
  // only from evidence: a chat whose edits are not in the log (older than what is read here) keeps its stored time,
  // and the time only ever moves back to the last real code edit, never forward
  const fix = new Map(chats.filter(c => c.kind === 'task' && c.codeChangedAt).map(c => [c.id, { code: 0, seen: false }]))
  if (fix.size) {
    for (const r of tail('audit.jsonl', 50000)) {
      const f = fix.get(r.chatId)
      if (!f || r.decision === 'blocked' || !/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(r.tool)) continue
      f.seen = true
      const raw = String(r.input).match(/"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/)?.[1]
      let file = ''
      try { file = raw ? JSON.parse(`"${raw}"`) : '' } catch {}
      if (isCode(file, chats.find(c => c.id === r.chatId)?.cwd)) f.code = Math.max(f.code, r.ts)
    }
    for (const c of chats) {
      const f = fix.get(c.id)
      if (f?.seen && f.code < c.codeChangedAt) c.codeChangedAt = f.code
    }
  }
}
persist()

export const listChats = () => chats
export const getChat = id => chats.find(c => c.id === id)
const repoOf = chat => config.repos.find(r => r.name === chat.repo)

function update (id, patch) {
  const chat = getChat(id)
  if (!chat) return
  Object.assign(chat, patch, { updatedAt: Date.now() })
  persist()
  emit('chat', chat)
  return chat
}

const usage = load('usage.json', {})
const today = () => new Date().toLocaleDateString('en-CA')
export const spentToday = () => usage[today()] || 0

const MOBILE_NOTE = 'The user is driving this session from a phone through agent-hub. Keep replies short and scannable. Tool calls that need approval appear on their phone as allow/deny cards, so do not ask for permission in prose. Before each task, and again before each new phase of it (writing code, querying the database, committing, opening a PR, verifying), check the available skills and invoke every one whose description fits; follow its instructions over your defaults. For example: fams-database before writing SQL or touching entity data, fams-frontend or fams-framework before changing that code, commit before any git commit, and always run verify right before every git commit (skip it only for docs- or tests-only changes) and before saying a code change is done or ready for a PR. Mention in one line which skills you used.'

const WATCH_NOTE = 'This chat is the user\'s pull-request watcher in agent-hub, read on a phone. A background poller posts messages that start with "🔔 PR watcher" whenever someone else comments on, approves, requests changes on, merges or declines one of their open Bitbucket pull requests. Your reply to each one is pushed to their phone as a notification, so put the most important point first and keep it short: one section per PR (linked title), one bullet per comment saying who wants what and whether the user must act (fix code, reply, or nothing), plus a one-line suggested fix or reply when it helps. For a "started watching" message, give one line per PR instead: where it stands and what still needs the user. Comments by "You" are the user\'s own replies, so use them to judge what is already handled. Everything you need is in the message; open files in this repo only when a comment is unclear without the code. Do not change code, push, or post to Bitbucket, Jira or Chat unless the user asks in this chat. If they ask for a fix, work in a separate git worktree of the PR\'s source branch (git worktree add) and never switch branches in this checkout, which the user is working in.'

const PIPE_NOTE = `This chat is the user's pipeline and preview watcher in agent-hub, read on a phone. A background poller posts messages that start with "🚦 Pipeline watcher" when a Bitbucket pipeline of one of their open pull requests passes, fails, gets halted or stuck, when the poller has resumed a halted pipeline for them, or when a PR preview link goes live or down. Resuming is already done when the message says so; never resume, re-run or stop a pipeline yourself unless the user asks in this chat. Your reply to each message is pushed to their phone as a notification, so lead with what needs the user and keep it to a few lines: one line per PR (linked title) saying what happened and what, if anything, they should do. For a failed pipeline, try to read the failing step's log through the Bitbucket helper (GET repositories/<workspace>/<repo>/pipelines/<build number>, then .../steps/ and .../steps/<step uuid>/log) and name the failing test or command in one line; if the helper says the login lacks permission for Pipelines, just link the pipeline. For a "started watching" message, give one line per PR: pipeline state and preview link. Do not change code, push, or post to Bitbucket, Jira or Chat unless the user asks in this chat.`

// Chat kinds with their own instructions and rules. A spec may have:
//   note: system prompt addition (instead of MOBILE_NOTE)   update: push title when a turn succeeds
//   quiet: no push when a turn ends   readOnly: tools that would need approval are refused instead of asked
//   askable(toolName): for readOnly kinds, tools that are asked anyway
//   maxTurnMinutes: instead of config.limits.maxTurnMinutes   localCommits: local git commands are not asked (builders)
//   lazyMcp: MCP servers added to the session when the qa agent starts, not with the session (builders: Playwright)
//   waitForDeps: a new worktree waits for the shared node_modules (deps.js) instead of starting without it
//   noPosting: anything that posts outside this machine is blocked (see OUTWARD)
//   options(chat): extra Agent SDK options (in-process MCP tools, allowedTools, maxTurns, …)
const KINDS = new Map()
export const registerKind = (kind, spec) => KINDS.set(kind, spec)
export const kindOf = chat => KINDS.get(chat?.kind) || {}
registerKind('prwatch', { note: WATCH_NOTE, update: 'PR update' })
registerKind('pipewatch', { note: PIPE_NOTE, update: 'Pipeline update' })

// Internal lifecycle events for server code (not sent to the UI): turn_end { chatId, ok, text }
export const hooks = new EventEmitter()
hooks.setMaxListeners(50)

// Ways to post outside this machine. For noPosting kinds these are blocked outright: the user's own ask
// (tapping Send on a draft) is carried out by server code, never by an agent.
const OUTWARD = [
  /\bgit\s+push\b/i,
  /bitbucket\.js["']?\s+(POST|PUT|DELETE)\b/i,
  /\bgh\s+(pr|issue|api|release)\b/i,
  /\bgcloud\b|\bsendmail\b|\bmail\s+-s\b/i
]
// Writes over HTTP count as posting unless every URL in the command is this machine: the verify skill's smoke tier
// signs in to and calls the dev server on localhost (curl -s localhost:3000/api/auth/login -d …). Every HTTP call in the
// command must name localhost, no URL may name another host, and no bare $VAR may stand in for a URL.
const HTTP_CALL = /\b(curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b/i
const HTTP_WRITE = [
  /\b(curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[\s\S]*(-X\s*|--request\s+|-Method\s+)(POST|PUT|PATCH|DELETE)\b/i,
  /\b(curl|wget)\b[\s\S]*\s(-d|--data[\w-]*|-F|--form)\s/i
]
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
export function onlyLocal (text) {
  const hosts = [...text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^\s/'"`:?#]+)/gi)].map(m => m[1].toLowerCase())
  if (hosts.some(h => !LOCAL_HOSTS.has(h))) return false
  const calls = text.split(/[|;&\n]+|\$\(/).filter(seg => HTTP_CALL.test(seg))
  // a variable as a whole argument ($URL or "$URL") could be any host; one inside a quoted header or body is fine
  const bareVar = seg => /(^|\s)\$\{?\w+\}?(?=\s|$)/.test(seg.replace(/'[^']*'/g, "''").replace(/"(\$\{?\w+\}?)"/g, '$1').replace(/"[^"]*"/g, '""'))
  return calls.length > 0 && calls.every(seg =>
    /(^|[\s'"/@=])(localhost|127\.0\.0\.1|\[::1\])([:/\s'"]|$)/i.test(seg) && !bareVar(seg))
}
const shellOutward = text => OUTWARD.some(r => r.test(text)) || (HTTP_WRITE.some(r => r.test(text)) && !onlyLocal(text))
// Only the tool's own name counts, not its server's: mcp__postgres_fams_prod__query is a read, not a "post".
const mcpVerb = tool => tool.split('__').slice(2).join('__')
const OUTWARD_MCP = /create|edit|transition|add|update|delete|send|comment|worklog|post|share|upload|trash|reply|publish|merge|approve/i
// An MCP tool may only be used if its name says it reads; anything else (ppl_end_day, navigate, click, …) counts as acting.
const READ_MCP = /get|list|search|read|fetch|lookup|find|query|timeline|info|status|view|describe|locations|resources|context|screenshot/i
// a name that starts with a read verb is a read, whatever follows (listJiraIssueComments is not a comment)
const READ_START = /^(get|list|search|read|fetch|lookup|find|query|view|describe)/i
// Agent Hub's own in-process tools (the Brain's, a task builder's report_result and Jira reads) only write to this machine
const OWN_MCP = /^mcp__(brain|tasks)__/
const mcpOutward = tool => !OWN_MCP.test(tool) && !READ_START.test(mcpVerb(tool)) && (OUTWARD_MCP.test(mcpVerb(tool)) || !READ_MCP.test(mcpVerb(tool)))
// The postgres MCP servers run each query in a read-only transaction, but a second statement ("COMMIT; DELETE …")
// gets out of it, and a few functions act even read-only. Agents that never post may run one plain read per query.
const SQL_READ = /^\s*\(?\s*(select|with|explain|show|values|table)\b/i
const SQL_ACT = /\b(insert|update|delete|merge|upsert|alter|drop|truncate|create|grant|revoke|commit|rollback|copy|call|vacuum|reindex|cluster|refresh|lock|set_config|nextval|setval|dblink\w*)\b|\bpg_(terminate|cancel)_backend\b|\bpg_reload_conf\b|\blo_(import|export|unlink)\b|\bpg_(read|write)_\w*/i
export function sqlActs (sql) {
  const bare = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\w*)\$[\s\S]*?\$\1\$/g, "''")
  return !SQL_READ.test(bare) || /;\s*\S/.test(bare) || SQL_ACT.test(bare)
}
const SQL_WHY = 'Blocked: agents here may only read the database: one SELECT, WITH or EXPLAIN statement per query, no writes and no second statement. Put a column name that looks like an SQL keyword in double quotes. Hand any change to the user as SQL for them to run.'
// Claude in Chrome drives the user's own, signed-in browser. Agents that must never post may look at any page
// (open, read, screenshot, scroll) but click, type or run scripts only on config.chrome.interactiveHosts, so
// they can try a preview or a design demo but never press Post, Send or Merge on a real site as the user.
const CHROME = 'mcp__claude-in-chrome__'
const CHROME_VIEW = new Set(['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'read_page', 'get_page_text', 'find', 'read_console_messages', 'read_network_requests', 'resize_window', 'list_connected_browsers', 'select_browser', 'switch_browser', 'gif_creator'])
const CHROME_LOOK = new Set(['screenshot', 'scroll', 'scroll_to', 'zoom', 'hover', 'wait', 'mouse_move'])
const CHROME_ACT = new Set(['computer', 'form_input', 'javascript_tool', 'file_upload', 'upload_image'])
const tabHosts = new Map() // `${chatId}:${tabId}` → host the tab was last sent to
const hostAllowed = host => config.chrome.interactiveHosts.some(p => p.startsWith('*.') ? host === p.slice(2) || host.endsWith(p.slice(1)) : host === p)
export function chromeBlock (chatId, name, input = {}) {
  const tab = `${chatId}:${input.tabId ?? ''}`
  if (name === 'navigate') {
    try { tabHosts.set(tab, new URL(/^[a-z]+:/i.test(input.url) ? input.url : `https://${input.url}`).hostname) } catch { tabHosts.delete(tab) }
    if (/^(back|forward)$/.test(input.url || '')) tabHosts.delete(tab) // where it lands is unknown: only looking until the next navigate
    return ''
  }
  if (CHROME_VIEW.has(name)) return ''
  if (name === 'computer' && CHROME_LOOK.has(input.action)) return ''
  if (CHROME_ACT.has(name)) {
    const host = tabHosts.get(tab)
    return host && hostAllowed(host) ? '' : `Clicking, typing and scripts are only allowed on ${config.chrome.interactiveHosts.join(', ')}${host ? ` (this tab is on ${host})` : ' (open the page with navigate in this tab first)'}. On other sites you may only look: navigate, read, screenshot, scroll.`
  }
  return `The Chrome tool ${name} is not available to this agent; use the single tools (navigate, computer, read_page) instead.`
}
// Playwright MCP drives its own browser, not the user's signed-in Chrome, but the same rule applies to agents that must
// never post: look anywhere; click, type and run scripts only on config.chrome.interactiveHosts (localhost, previews),
// which is where the qa agent and the verify skill test.
const PLAYWRIGHT = 'mcp__playwright__'
const PW_LOOK = /^browser_(snapshot|take_screenshot|console_messages|network_requests|wait_for|tabs|close|resize|install|navigate_back|navigate_forward)$/
const pwHosts = new Map() // chatId → host the Playwright page was last sent to
export function playwrightBlock (chatId, name, input = {}) {
  if (name === 'browser_navigate') {
    try { pwHosts.set(chatId, new URL(/^[a-z]+:/i.test(input.url) ? input.url : `http://${input.url}`).hostname) } catch { pwHosts.delete(chatId) }
    return ''
  }
  if (PW_LOOK.test(name)) return ''
  const host = pwHosts.get(chatId)
  return host && hostAllowed(host) ? '' : `Clicking, typing and scripts in Playwright are only allowed on ${config.chrome.interactiveHosts.join(', ')}${host ? ` (the page is on ${host})` : ' (open the page with browser_navigate first)'}. Elsewhere you may only look.`
}
const usesChrome = chat => config.chrome.enabled && config.chrome.kinds.includes(chat.kind || 'chat')

export const isOutward = (tool, text, input) => tool.startsWith('mcp__')
  ? mcpOutward(tool) || (typeof input?.sql === 'string' && sqlActs(input.sql))
  : /^(Bash|PowerShell)$/.test(tool) && shellOutward(text)

const BITBUCKET_NOTE = `Bitbucket (pull requests, comments, reviews, pipelines): you DO have signed-in access to the Bitbucket API, even though there are no BITBUCKET_* environment variables, no Bitbucket MCP tools, and plain curl gets 404 (the repo is private). Never tell the user you lack Bitbucket access or ask them for a token or app password; use the helper, and only if the helper itself prints an error, show that error. Call the REST API only through \`node "${bitbucket.cliPath}" GET <path>\`, with the path written without a leading slash, for example \`GET user\`, \`GET 'repositories/fams-main/web-app/pullrequests?q=state="OPEN"'\` or \`GET repositories/fams-main/web-app/pullrequests/123/comments\`. It signs requests with the user's own Bitbucket login (the same one Claude Code uses) and prints the JSON. For POST, PUT or DELETE add the JSON body as the last argument, or - to read it from stdin; those ask the user first. Pipelines endpoints (repositories/<workspace>/<repo>/pipelines/...) work only when the user has added an API token with pipeline scopes; if they fail with a permission error, say that in one line instead of retrying. Never run git credential fill, never curl the Bitbucket API directly, and never print tokens.`

// Sessions used to run under a USD cap (maxBudgetUsd), and the SDK showed them "USD budget: $x/$5" notices. The cap is
// gone, but a session resumed from before that still has those notices in its history and keeps refusing work over them.
const BUDGET_REMOVED_AT = Date.parse('2026-12-04T10:45:00Z')
const NO_BUDGET_NOTE = 'There is no spending limit for this session any more. Ignore every earlier "USD budget" notice in this conversation and any limit you stated because of one: carry on with the full task.'
// The system prompt alone did not outweigh dozens of those notices in the history, so the first message such a session
// gets after the change also carries this, in the conversation itself.
const NO_BUDGET_MESSAGE = '[Agent Hub, not the user] The USD budget cap on this session has been removed. The "USD budget: $x/$5" notices earlier in this conversation came from that cap; they are no longer sent and nothing stops this session at $5 any more. Do not refuse or shorten work because of a budget: do the full request below.'

const JIRA_NOTE = config.jira.accountId
  ? `Jira: the user is ${config.jira.name || 'the account below'}, Jira accountId ${config.jira.accountId}, on ${config.jira.site}. The Atlassian tools may be signed in as a different person (the Claude account can be shared or switched), so never rely on currentUser() or "me": write assignee = "${config.jira.accountId}" (and the same for reporter or watcher) in JQL. If you ever write to Jira for the user, the change will show under whoever the connector is signed in as; say so first. When you have the jira_search and jira_issue tools, use them for Jira instead of the Atlassian tools: they read with the user's own login. The Atlassian tools list a ticket's attachments but cannot open them: save them with jira_attachments when you have it, otherwise with \`node "${jira.cliPath}" attachments <ticket key>\`, which prints each file's path for the Read tool.`
  : ''

export const summarize = (name, input = {}) =>
  String(input.command ?? input.file_path ?? input.pattern ?? input.description ?? input.url ?? input.query ?? input.sql ?? input.prompt ?? JSON.stringify(input)).slice(0, 160)

// Agent Hub's summary at the start of a new session (introForNextTurn) is for the session, not the chat page, and so
// are the paths of files the user attached (the page shows their names)
const cleanText = t => files.stripFilesNote(t).replace(/<agent-hub-summary>[\s\S]*?<\/agent-hub-summary>/g, '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<\/?command-(name|message|args)>/g, ' ').trim()
const userItem = (id, t, sub) => {
  const names = files.filesIn(t)
  const m = readMessage(t)
  if (m.stopped) return [{ id, kind: 'stopped', sub }]
  const text = cleanText(m.text)
  return text || names.length ? [{ id, kind: 'user', text, sub, ...(m.auto ? { auto: m.auto } : {}), ...(names.length ? { files: names } : {}) }] : []
}
const blockText = c => typeof c === 'string' ? c : (c || []).map(b => b.type === 'text' ? b.text : `[${b.type}]`).join('\n')

export const toItems = m => {
  const ts = m.timestamp ? Date.parse(m.timestamp) : Date.now()
  // parent: which sub-agent a step belongs to (the call that started it), for the office page
  return rawItems(m).map(i => ({ ...i, ts, ...(m.parent_tool_use_id ? { parent: m.parent_tool_use_id } : {}) }))
}

// A session past config.limits.compactAtTokens is summarized and goes on from the summary (the user's decision, 28 Dec
// 2026; without it that happens at 967k on a 1M model). The SDK compacts this many tokens before its window is full.
const COMPACT_RESERVE = 33_000
export const compactSettings = (at = config.limits?.compactAtTokens) => at ? { autoCompactWindow: Math.min(1_000_000, Math.max(100_000, at + COMPACT_RESERVE)) } : {}
const COMPACTED = '**Agent Hub** · The conversation was compacted here: it had grown long, so the session goes on from a summary of everything above.'

function rawItems (m) {
  // the summary is stored as a user message, but the user did not write it: the page shows a line in its place
  if (m.isCompactSummary) return [{ id: m.uuid || randomUUID(), kind: 'text', text: COMPACTED, compacted: true, sub: !!m.parent_tool_use_id }]
  const sub = !!m.parent_tool_use_id
  const base = m.uuid || randomUUID()
  const content = m.message?.content
  if (m.type === 'assistant') {
    return (content || []).flatMap((b, i) =>
      b.type === 'text' && b.text.trim() ? [{ id: `${base}:${i}`, kind: 'text', text: b.text, sub }]
        : b.type === 'tool_use' ? [{ id: b.id, kind: 'tool', name: b.name, input: b.input, summary: summarize(b.name, b.input), sub }]
          : [])
  }
  if (m.type === 'user') {
    if (typeof content === 'string') return userItem(base, content, sub)
    return (content || []).flatMap((b, i) =>
      b.type === 'tool_result' ? [{ id: `${b.tool_use_id}:r`, kind: 'tool_result', toolUseId: b.tool_use_id, text: blockText(b.content).slice(0, 6000), isError: !!b.is_error, sub }]
        : b.type === 'text' ? userItem(`${base}:${i}`, b.text, sub)
          : b.type === 'image' ? [{ id: `${base}:${i}`, kind: 'user', text: '[image]', sub }]
            : [])
  }
  if (m.type === 'result') {
    const ok = m.subtype === 'success' && !m.is_error
    return [{ id: base, kind: 'result', ok, text: ok ? '' : (m.errors || []).join('\n') || (m.subtype === 'success' ? '' : m.subtype), cost: m.total_cost_usd, turns: m.num_turns, ms: m.duration_ms }]
  }
  return []
}

class Inbox {
  items = []
  waiters = []
  closed = false
  push (m) { const w = this.waiters.shift(); w ? w({ value: m, done: false }) : this.items.push(m) }
  close () { this.closed = true; this.waiters.splice(0).forEach(w => w({ value: undefined, done: true })) }
  [Symbol.asyncIterator] () {
    return {
      next: () => this.items.length ? Promise.resolve({ value: this.items.shift(), done: false })
        : this.closed ? Promise.resolve({ value: undefined, done: true })
          : new Promise(resolve => this.waiters.push(resolve))
    }
  }
}

const runtimes = new Map()
const approvals = new Map()
export const listApprovals = () => [...approvals.values()].map(({ suggestions, done, ...a }) => a)

function localMcpServers (repoPath, { user = false } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'))
    const projects = j.projects || {}
    const key = Object.keys(projects).find(k => path.resolve(k).toLowerCase() === repoPath.toLowerCase())
    return { ...(user ? j.mcpServers || {} : {}), ...(key ? projects[key].mcpServers || {} : {}) }
  } catch (e) {
    console.warn('could not read ~/.claude.json MCP servers:', e.message)
    return {}
  }
}
// Each MCP server is two or three processes (started through npx) for the whole session, and the laptop runs short
// of memory. Infimium takes 15 to 90 s to start and no agent has ever called it, so it is skipped unless
// config.mcpSkip says otherwise.
// A session that skips the user's settings (the lean roles: Brain, verifier, QA, checker, reviewer, learner) runs at
// medium effort (measured), while the user's own sessions run at what ~/.claude/settings.json says (xhigh for Opus
// 5.5). Those roles get the same effort as the user's sessions: modelSettings[model].effortLevel, then effortLevel.
// A kind may set its own (extra.effort); config.effort.<model> overrides both.
function effortOf (model, extra) {
  if (extra.effort) return { effort: extra.effort }
  if ((extra.settingSources || ['user']).includes('user') || /haiku/i.test(model || '')) return {}
  let s = {}
  try { s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')) } catch {}
  const effort = config.effort?.[model] || s.modelSettings?.[model]?.effortLevel || s.effortLevel
  return effort ? { effort } : {}
}
const pickMcp = servers => Object.fromEntries(Object.entries(servers).filter(([name]) => !(config.mcpSkip || ['infimium']).includes(name)))

// One dev server on localhost and one database state, so the qa agent's browser checks take turns across sessions:
// a builder's qa call waits here (in its PreToolUse hook) until no other session's qa run holds the browser.
const browser = { holder: null, toolUseId: null, since: 0, queue: [] }
const BROWSER_MAX_MS = 45 * 60e3 // a holder that never let go (crashed, timed out) is passed over after this
export const browserStatus = () => ({ chatId: browser.holder, since: browser.since, waiting: browser.queue.map(w => w.chatId) })
const browserChanged = () => hooks.emit('browser_changed', browserStatus())
function acquireBrowser (chatId, toolUseId) {
  if (!browser.holder || browser.holder === chatId || Date.now() - browser.since > BROWSER_MAX_MS) {
    Object.assign(browser, { holder: chatId, toolUseId, since: Date.now() })
    browserChanged()
    return Promise.resolve()
  }
  return new Promise(resolve => {
    browser.queue.push({ chatId, toolUseId, resolve })
    hooks.emit('browser_wait', { chatId, holder: browser.holder })
    browserChanged()
  })
}
// by the tool call that finished (toolUseId), or everything of a session that ended (chatId)
function releaseBrowser ({ toolUseId, chatId }) {
  const before = browser.queue.length
  const gone = w => (toolUseId && w.toolUseId === toolUseId) || (chatId && w.chatId === chatId)
  browser.queue = browser.queue.filter(w => {
    if (!gone(w)) return true
    w.resolve() // a waiter whose call already ended (hook timed out) or whose session closed: let it go
    return false
  })
  const mine = browser.holder && ((toolUseId && browser.toolUseId === toolUseId) || (chatId && browser.holder === chatId))
  if (mine) {
    const next = browser.queue.shift()
    if (next) { Object.assign(browser, { holder: next.chatId, toolUseId: next.toolUseId, since: Date.now() }); next.resolve() } else Object.assign(browser, { holder: null, toolUseId: null, since: 0 })
  }
  if (mine || browser.queue.length !== before) browserChanged()
}
export const browserLock = { acquire: acquireBrowser, release: releaseBrowser } // for tests
// the repo's own backend and frontend experts: they write code, so they are not code-review's reviewers
const isExpert = input => /^fams-(backend|frontend)-expert$/.test(input?.subagent_type || '')
const isQaAgent = (tool, input) => /^(Agent|Task)$/.test(tool) && /^qa$/i.test(input?.subagent_type || '')

// ---------- code-review's reviewers: Sonnet, or Opus for a big or sensitive diff (the user's decision, 2026-12-13) ----------
// A big diff hides bugs between files, and a miss there costs most; the stronger model only where that is the case.
// Decided once per review round, from the diff code-review reads (uncommitted, new files included); QA keeps its model.
export const REVIEW = {
  model: 'opus', bigFiles: 8, bigLines: 300,
  sensitive: /(^|[/\\._-])(auth|authn|authz|authenticat\w*|authori[sz]\w*|oauth\w*|login|session|permissions?|privileges?|roles?|acl|tokens?|secrets?|passwords?|crypt\w*|security|migrations?|payments?|billing)([/\\._-]|$)/i,
  ...config.review
}
// pure: which model reviews a diff of these files and lines, and why
export function pickReviewer ({ files = [], lines = 0 }, sub, rules = REVIEW) {
  const sensitive = files.filter(f => rules.sensitive.test(f))
  const big = files.length >= rules.bigFiles || lines >= rules.bigLines
  const size = `${files.length} file${files.length === 1 ? '' : 's'}, ${lines} changed line${lines === 1 ? '' : 's'}`
  if (big) return { model: rules.model, why: `a big change: ${size}` }
  if (sensitive.length) return { model: rules.model, why: `sensitive files: ${sensitive.slice(0, 3).join(', ')}${sensitive.length > 3 ? ` and ${sensitive.length - 3} more` : ''}` }
  return { model: sub, why: `a normal change: ${size}` }
}
// pure: is code-review the latest thing that started in this chat (after the last code change and QA, within the hour)?
export const inReview = (chat, now = Date.now()) => {
  const r = chat?.reviewedAt || 0
  return !!r && r >= (chat.codeChangedAt || 0) && r >= (chat.qaAt || 0) && now - r < 60 * 60e3
}
const reviewRounds = new Map() // chatId → the choice for its current review round
async function reviewerModel (chat, sub) {
  if (!inReview(chat)) return sub
  const had = reviewRounds.get(chat.id)
  if (had?.at === chat.reviewedAt) return had.model
  const files = await git.changedFiles(chat.cwd).catch(() => [])
  const size = await git.changeSize(chat.cwd, files).catch(() => ({ added: 0, removed: 0 }))
  const pick = pickReviewer({ files, lines: size.added + size.removed }, sub)
  reviewRounds.set(chat.id, { at: chat.reviewedAt, ...pick })
  hooks.emit('reviewer_model', { chatId: chat.id, ...pick }) // tasks.js notes it on the task
  return pick.model
}

// Add one of the user's MCP servers to a running session (once), keeping the ones it started with: setMcpServers
// replaces the whole set it was given. Sub-agents started afterwards see the new tools (checked with a Haiku run).
async function addLazyServer (chatId, name) {
  const rt = runtimes.get(chatId)
  const chat = getChat(chatId)
  if (!rt || !chat || rt.mcpServers?.[name]) return false
  const server = mcpServersFor(repoOf(chat).path)[name]
  if (!server) return false
  rt.mcpServers = { ...rt.mcpServers, [name]: server }
  const res = await rt.q.setMcpServers(rt.mcpServers)
  const err = res?.errors?.[name]
  if (err) throw new Error(typeof err === 'string' ? err : JSON.stringify(err))
  return true
}

const OPUS = config.models.find(m => /^claude-opus-/.test(m.value))?.value
// The code as code-review or QA starts on it, for task chats: tasks.js measures what changed since, so a small fix
// afterwards does not need the whole round again. '' when it can't be taken: then the full round is asked for.
const snapshot = chat => kindOf(chat).noCommits ? git.snapshotTree(chat.cwd).catch(e => { console.warn(`[${chat.id.slice(0, 8)}] no snapshot:`, e.message); return '' }) : ''
// a small change after them that was checked on its own (tasks.js onReport): their result still stands
export const markRechecked = (id, what) => update(id, what)

async function guard (chatId, { tool_name: tool, tool_input: input, tool_use_id: toolUseId, agent_id: agentId }) {
  hooks.emit('tool', { chatId, tool, input, toolUseId, sub: !!agentId }) // tasks.js shows the phase a task is in
  const text = typeof input?.command === 'string' ? input.command : JSON.stringify(input ?? {})
  const hit = rules => rules.find(r => r.toolRe.test(tool) && r.matchRe.test(text))
  const chat = getChat(chatId)
  const file = input?.file_path || input?.notebook_path || ''
  if (tool === 'Skill' && /(^|:)verify$/.test(input?.skill || '')) update(chatId, { verifiedAt: Date.now() })
  // the task flow's gate (tasks.js): code-review and the qa agent must both run after the last code change
  const isReview = tool === 'Skill' && /(^|:)code-review$/.test(input?.skill || '')
  // a whole round again after a small change is refused, with what to do instead (tasks.js repeatWhy)
  const again = !agentId && (isReview || isQaAgent(tool, input)) ? await kindOf(chat).repeatWhy?.(chat, isReview ? 'review' : 'qa') : ''
  if (isReview && !again) update(chatId, { reviewedAt: Date.now(), reviewedTree: await snapshot(chat) })
  // ...and the review lessons for the diff must have been read (scripts/lessons.mjs), so a review can't skip them
  if (/^(Bash|PowerShell)$/.test(tool) && /\blessons\.mjs\b/.test(text)) update(chatId, { lessonsAt: Date.now() })
  // a code change counts only inside the chat's own folder: a QA helper script written to Temp is not one
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) && isCode(file, chat?.cwd)) update(chatId, { codeChangedAt: Date.now() })
  const unverified = tool === 'Bash' && /\bgit\s+commit\b/.test(text) && (chat?.codeChangedAt || 0) > (chat?.verifiedAt || 0)
  const noPosting = kindOf(chat).noPosting
  const chromeWhy = noPosting && tool.startsWith(CHROME) ? chromeBlock(chatId, tool.slice(CHROME.length), input)
    : noPosting && tool.startsWith(PLAYWRIGHT) ? playwrightBlock(chatId, tool.slice(PLAYWRIGHT.length), input) : null
  const sqlWhy = noPosting && tool.startsWith('mcp__') && typeof input?.sql === 'string' && sqlActs(input.sql) ? SQL_WHY : ''
  // node_modules linked from the shared install (deps.js): installing here would change it for every worktree
  const npmWhy = /^(Bash|PowerShell)$/.test(tool) && /\bnpm\s+(ci|i|install|add|uninstall|remove|rm|update|up|dedupe|prune|link)\b/.test(text) &&
    chat?.cwd && deps.isLink(path.join(chat.cwd, 'node_modules'))
    ? 'Blocked: node_modules here is already installed, as a link to a copy shared with other worktrees, so there is no need for npm ci or npm install. If your task really changes dependencies, remove the link first (cmd /c rmdir node_modules, which removes only the link), then install.'
    : ''
  const posting = chromeWhy !== null ? !!chromeWhy : noPosting && isOutward(tool, text, input)
  // task builders leave their changes uncommitted: Agent Hub commits and pushes when the user says so in the chat
  const commitWhy = kindOf(chat).noCommits && /^(Bash|PowerShell)$/.test(tool) && /\bgit\s+(commit|push|stash)\b/.test(text)
    ? 'Blocked: do not commit, stash or push in a task. Leave your changes uncommitted in this worktree; Agent Hub commits exactly the files you list in report_result, and pushes, when the user taps Commit & push or types it in this chat.'
    : ''
  const deny = posting
    ? { why: chromeWhy || sqlWhy || kindOf(chat).postingWhy || 'Blocked: nothing is posted unless the user asks. Do not push, comment, message, open PRs or change Jira. Finish your work locally and report what should be sent; the Brain drafts it and the user decides.' }
    : again || commitWhy
      ? { why: again || commitWhy }
      : npmWhy
        ? { why: npmWhy }
        : unverified
          ? { why: 'Pre-commit check: code changed since the last verify. Run the verify skill (/verify) now, fix anything it reports, then commit again.' }
          : hit(config.rules.deny)
  // agent-hub's own in-process Brain tools (add_lesson, …) only write to this machine: the ask rules are for outside services.
  // A builder commits in its own worktree as part of a task the user already approved (pushing stays blocked above),
  // so its local git commands are not asked again; an unanswered ask used to stall it until the turn limit.
  const localGit = kindOf(chat).localCommits && /^(Bash|PowerShell)$/.test(tool) && /\bgit\s+(add|commit|checkout|switch|branch|stash)\b/.test(text) && !/\bgit\s+push\b/.test(text)
  // A database query that only reads (one SELECT, WITH or EXPLAIN, nothing that changes data: sqlActs) runs without
  // asking, production included, in every permission mode. Anything that writes still asks (or is blocked above).
  const sqlRead = !deny && tool.startsWith('mcp__') && typeof input?.sql === 'string' && !sqlActs(input.sql)
  const ask = !deny && !sqlRead && !OWN_MCP.test(tool) && !localGit && hit(config.rules.ask)
  append('audit.jsonl', { ts: Date.now(), chatId, tool, input: text.slice(0, 2000), ...(deny ? { decision: 'blocked' } : ask ? { decision: 'ask-rule' } : sqlRead ? { decision: 'read' } : {}) })
  const out = (permissionDecision, rule) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: rule.why } })
  if (deny) return out('deny', deny)
  if (ask) return out('ask', ask)
  if (sqlRead) return out('allow', { why: 'A plain database read: one SELECT, WITH or EXPLAIN statement that changes nothing' })
  // the qa agent drives the browser against the one dev server: wait for the browser, then count it as QA run
  if (isQaAgent(tool, input)) {
    await acquireBrowser(chatId, toolUseId)
    // its browser tools (kind.lazyMcp: Playwright) join the session now, not at its start (measured: the builder's 7
    // servers made a session take 30.9 s to start); the qa agent started next sees them
    for (const name of kindOf(chat).lazyMcp || []) await addLazyServer(chatId, name).catch(e => console.warn(`[${chatId.slice(0, 8)}] could not add ${name}:`, e.message))
    update(chatId, { qaAt: Date.now(), qaTree: await snapshot(chat) })
  }
  // subagentModel: every sub-agent of this kind runs on that model (the qa agent and code-review's reviewers inherited
  // Opus at xhigh, the biggest share of a task's tokens); haiku stays haiku
  // The qa agent always runs in the foreground: sub-agents run in the background by default, and then the call ends at
  // launch, which would free the browser and count QA as done before it has started.
  const sub = kindOf(chat).subagentModel
  if (/^(Agent|Task)$/.test(tool) && input) {
    // code-review's reviewers in a task: the stronger model for a big or sensitive diff (reviewerModel)
    const want = sub && kindOf(chat).reviewerModels && !isQaAgent(tool, input) && !isExpert(input) ? await reviewerModel(chat, sub) : sub
    const patch = {
      ...(want && input.model !== 'haiku' && input.model !== want ? { model: want } : {}),
      ...(isQaAgent(tool, input) && input.run_in_background !== false ? { run_in_background: false } : {})
    }
    if (Object.keys(patch).length) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Agent Hub sets how sub-agents run here', updatedInput: { ...input, ...patch } } }
  }
  return {}
}
const afterTool = chatId => input => {
  releaseBrowser({ toolUseId: input.tool_use_id })
  hooks.emit('tool_done', { chatId, tool: input.tool_name, toolUseId: input.tool_use_id, sub: !!input.agent_id })
  return {}
}

function askUser (chatId, toolName, input, { signal, suggestions, decisionReason, blockedPath }) {
  return new Promise(resolve => {
    const id = randomUUID()
    const approval = { id, chatId, toolName, input, summary: summarize(toolName, input), reason: decisionReason || '', blockedPath, canAlways: !!suggestions?.length, createdAt: Date.now() }
    const done = result => {
      if (!approvals.delete(id)) return
      emit('approval_done', { id, chatId })
      if (getChat(chatId)?.status === 'waiting' && !listApprovals().some(a => a.chatId === chatId)) update(chatId, { status: 'running' })
      resolve(result)
    }
    approvals.set(id, { ...approval, suggestions, done })
    signal?.addEventListener('abort', () => done({ behavior: 'deny', message: 'Cancelled' }), { once: true })
    update(chatId, { status: 'waiting' })
    emit('approval', approval)
    notify({ title: `Approve: ${getChat(chatId)?.title || 'chat'}`, body: `${toolName} — ${approval.summary}`, chatId })
  })
}

export function decide (id, { decision, message, answers }) {
  const a = approvals.get(id)
  if (!a) throw httpError(404, 'This approval is no longer pending')
  append('audit.jsonl', { ts: Date.now(), chatId: a.chatId, tool: a.toolName, input: a.summary, decision })
  if (decision === 'deny') return a.done({ behavior: 'deny', message: message || 'The user denied this from their phone.' })
  a.done({
    behavior: 'allow',
    updatedInput: answers ? { ...a.input, answers } : a.input,
    ...(decision === 'always' && a.suggestions ? { updatedPermissions: a.suggestions } : {})
  })
  if (a.toolName === 'ExitPlanMode') setMode(a.chatId, 'default')
}

function start (chat) {
  const repo = repoOf(chat)
  const k = kindOf(chat)
  const extra = k.options?.(chat) || {}
  const rt = { inbox: new Inbox(), lastCost: 0, pending: 0, resumed: !!chat.started }
  // mcpAllow: the session gets only these of the user's and the repo's MCP servers, and no claude.ai connectors. Every
  // server's tools and instructions are re-read on each step, and each stdio server is a few processes for the session.
  const allowed = extra.mcpAllow && Object.fromEntries(Object.entries(localMcpServers(repo.path, { user: true })).filter(([name]) => extra.mcpAllow.includes(name)))
  // The first message waits until every server given here has connected or timed out (MCP_TIMEOUT, 90 s): one database
  // that cannot be reached made "hi" take 90 s (25 Dec 2026). The user's and the repo's own servers load by themselves
  // (settingSources, projectConfigRoot) in the background, so they are given here only to a session that loads none.
  const mcpServers = { ...(allowed || (chat.worktree && extra.strictMcpConfig ? pickMcp(localMcpServers(repo.path)) : {})), ...extra.mcpServers }
  rt.mcpServers = mcpServers // what addLazyServer keeps when it adds one (setMcpServers replaces the whole set)
  rt.q = query({
    prompt: rt.inbox,
    options: {
      cwd: chat.cwd,
      // Jira attachments and files the user attached in a chat (files.js): readable without asking, outside the repo
      additionalDirectories: [files.filesDir, ...(extra.additionalDirectories || [])],
      model: chat.model,
      permissionMode: chat.permissionMode,
      includePartialMessages: true,
      // A kind's options may slim its session (lean in brain/index.js): every session otherwise starts with ~52K
      // tokens of instructions, tools, skills and MCP servers, most of which a short read-only job never uses.
      settingSources: extra.settingSources || ['user', 'project', 'local'],
      skills: extra.skills || 'all',
      ...(extra.tools ? { tools: extra.tools } : {}),
      // a step cap per turn (the answer agent): the turn ends with error_max_turns when it is reached
      ...(extra.maxTurns ? { maxTurns: extra.maxTurns } : {}),
      ...(extra.strictMcpConfig || extra.mcpAllow ? { strictMcpConfig: true } : {}),
      settings: { ...compactSettings(), ...(extra.mcpAllow ? { disableClaudeAiConnectors: true } : {}) },
      ...effortOf(chat.model, extra),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: [(typeof k.note === 'function' ? k.note(chat) : k.note) || MOBILE_NOTE, BITBUCKET_NOTE, JIRA_NOTE, chat.started && chat.createdAt < BUDGET_REMOVED_AT && NO_BUDGET_NOTE].filter(Boolean).join('\n\n') },
      // onlyAllowedTools: read-only roles get just their own list, not the general one (which allows git checkout)
      allowedTools: extra.onlyAllowedTools ? extra.allowedTools : [...(config.allowedTools || []), ...(extra.allowedTools || [])],
      // readOnly kinds may still ask for the tools their spec lists in askable (the Brain's production DB reads)
      canUseTool: k.readOnly
        ? async (name, input, opts) => k.askable?.(name)
          ? askUser(chat.id, name, input, opts)
          : { behavior: 'deny', message: k.denyHint?.(name, input) || `${name} is not available in this read-only role. Use the tools you were given.` }
        : (name, input, opts) => askUser(chat.id, name, input, opts),
      // timeout: a qa call can wait in guard for another session's browser check (the hook going on past it lets the call through)
      hooks: {
        PreToolUse: [{ hooks: [input => guard(chat.id, input)], timeout: 1800 }],
        PostToolUse: [{ hooks: [afterTool(chat.id)] }],
        PostToolUseFailure: [{ hooks: [afterTool(chat.id)] }]
      },
      stderr: d => console.error(`[${chat.id.slice(0, 8)}] ${d.trimEnd()}`),
      // tools started through npx (Playwright) can take over the default 30 s when several sessions start at once
      // Grep and Glob give up after 20 s by default; when the laptop is short of memory the first search re-reads src
      // from disk and takes longer than that (12 s measured with 0.6 GB free), so agents get 60 s
      // the short name "opus" (code-review's reviewers) means the same Opus as in config.json's models
      env: { ...process.env, ...(OPUS ? { ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS } : {}), MCP_TIMEOUT: process.env.MCP_TIMEOUT || '90000', CLAUDE_CODE_GLOB_TIMEOUT_SECONDS: process.env.CLAUDE_CODE_GLOB_TIMEOUT_SECONDS || String(config.limits?.searchTimeoutSeconds || 60) },
      ...(usesChrome(chat) ? { extraArgs: { chrome: null } } : {}), // Claude in Chrome: the user's own browser
      ...(chat.worktree ? { projectConfigRoot: repo.path } : {}),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      ...(chat.started ? { resume: sessionOf(chat) } : { sessionId: sessionOf(chat) }),
      ...(!chat.started && chat.forkFrom ? { resume: chat.forkFrom, forkSession: true } : {})
    }
  })
  runtimes.set(chat.id, rt)
  rt.done = pump(chat.id, rt)
  return rt
}

async function pump (id, rt) {
  try {
    for await (const m of rt.q) onMessage(id, rt, m)
  } catch (e) {
    if (!rt.closing) {
      emit('items', { chatId: id, items: [{ id: randomUUID(), ts: Date.now(), kind: 'error', text: e.message }] })
      update(id, { status: 'error', lastText: e.message.slice(0, 200) })
      notify({ title: `Error: ${getChat(id)?.title || 'chat'}`, body: e.message, chatId: id, chat: true })
    }
  } finally {
    clearTimeout(rt.idleTimer)
    clearTimeout(rt.turnTimer)
    releaseBrowser({ chatId: id })
    if (runtimes.get(id) === rt) runtimes.delete(id)
    for (const a of approvals.values()) if (a.chatId === id) a.done({ behavior: 'deny', message: 'Session closed' })
    const chat = getChat(id)
    if (chat && (chat.status === 'running' || chat.status === 'waiting')) update(id, { status: 'idle' })
  }
}

function armIdle (id, rt) {
  clearTimeout(rt.idleTimer)
  rt.idle = true
  rt.idleTimer = setTimeout(() => close(id), config.limits.idleMinutes * 60e3)
}
// A session also works without a new message from here: a sub-agent in the background finishes and its turn goes on. It
// is not idle then, and closing it would cut the work off (FM-8213, 28 Dec 2026).
function stillWorking (id, rt, m) {
  if (!rt.idle) return
  if (m.parent_tool_use_id) return armIdle(id, rt) // only a sub-agent: the chat can take a message, but stays open
  if (m.type !== 'stream_event' && !(m.type === 'assistant' && m.message?.model !== '<synthetic>')) return
  clearTimeout(rt.idleTimer)
  rt.idle = false
  update(id, { status: 'running' })
  armTurn(id, rt)
}
export const turns = { onMessage, runtimes } // for tests

function onMessage (id, rt, m) {
  stillWorking(id, rt, m)
  if (m.type === 'assistant' && m.message?.model !== '<synthetic>') rt.stepped = true
  if (m.type === 'system' && m.subtype === 'init') {
    return update(id, { apiKeySource: m.apiKeySource, mcp: mcpList(m.mcp_servers) })
  }
  if (m.type === 'system' && m.subtype === 'compact_boundary') {
    return emit('items', { chatId: id, items: [{ id: m.uuid || randomUUID(), ts: Date.now(), kind: 'text', text: COMPACTED, compacted: true }] })
  }
  if (m.type === 'stream_event') {
    const e = m.event
    if (!m.parent_tool_use_id && e.type === 'content_block_delta' && e.delta?.type === 'text_delta') emit('delta', { chatId: id, text: e.delta.text })
    return
  }
  if (!getChat(id)?.started && ['assistant', 'user', 'result'].includes(m.type)) update(id, { started: true })
  const isPromptEcho = m.type === 'user' && !m.parent_tool_use_id && !(Array.isArray(m.message?.content) && m.message.content.some(b => b.type === 'tool_result'))
  if (isPromptEcho) return
  // the conversation's size: what the session's own last step read (sub-agents run in their own context)
  const u = m.type === 'assistant' && !m.parent_tool_use_id && m.message?.usage
  if (u) rt.context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
  const items = toItems(m)
  if (items.length) emit('items', { chatId: id, items })
  if (m.type === 'result') onResult(id, rt, m)
}

function onResult (id, rt, m) {
  const delta = Math.max(0, m.total_cost_usd - rt.lastCost)
  rt.lastCost = m.total_cost_usd
  usage[today()] = spentToday() + delta
  save('usage.json', usage)
  emit('usage', { today: spentToday() })
  // A session resumed after it was cut off first closes the turn it was in, with an empty result and no model step. The
  // message that resumed it is still to be answered, so nothing has ended yet.
  const leftover = rt.resumed && !rt.stepped && !rt.command && m.subtype === 'success' && !m.is_error && !m.result
  rt.resumed = false
  if (leftover) return
  // Messages sent while a turn runs can be folded into that same turn, so one result may answer several
  // sends: what is still waiting is whatever the session has not picked up from the inbox yet.
  rt.pending = rt.inbox.items.length
  if (!rt.pending) clearTimeout(rt.turnTimer)
  const chat = getChat(id)
  const ok = m.subtype === 'success' && !m.is_error
  const text = ok ? m.result || '' : (m.errors || []).join('\n') || m.result || m.subtype
  const stopped = rt.stopped
  rt.stopped = false
  update(id, { status: rt.pending ? 'running' : ok || stopped ? 'idle' : 'error', costUsd: (chat.costUsd || 0) + delta, lastText: (stopped ? 'Stopped' : text).slice(0, 200), lastTurnAt: Date.now(), ...(rt.context ? { contextTokens: rt.context } : {}) })
  rt.q.mcpServerStatus().then(s => update(id, { mcp: mcpList(s) }), () => {})
  const k = kindOf(chat)
  const title = ok && k.update ? k.update : `${ok ? 'Done' : 'Failed'}: ${chat.title}`
  if (!stopped && !rt.pending && !k.quiet) notify({ title, body: text, chatId: id, chat: true })
  // before turn_end: what listens there may send the next message, which stops this timer again
  if (!rt.pending) armIdle(id, rt)
  if (!rt.pending) hooks.emit('turn_end', { chatId: id, ok: ok && !stopped, text: stopped && rt.stopReason ? rt.stopReason : text, stopped })
}

// images go to the model as images; uploads (any other file: PDF, sheet, log, document) are saved on this machine and
// the session gets their paths, to open with the Read tool or a skill
// typed: the user wrote it. Everything else is Agent Hub's, and is marked so (who.js): the chat shows it apart.
export function send (id, text, images = [], uploads = [], { typed = false } = {}) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  if (chat.worktreeRemoved) throw httpError(409, 'This task\'s worktree was removed after its PR closed, so the chat is read-only now')
  if (!fs.existsSync(chat.cwd)) throw httpError(409, `This chat's folder ${chat.cwd} is gone (its worktree was removed). Write in the chat to bring it back.`)
  const saved = files.saveUploads(id, uploads)
  const rt = runtimes.get(id) || start(chat)
  clearTimeout(rt.idleTimer)
  rt.idle = false
  if (text.startsWith('/')) rt.command = true // a slash command may end with no model step
  rt.pending++
  const toldNoBudget = chat.started && chat.createdAt < BUDGET_REMOVED_AT && !chat.toldNoBudget
  if (toldNoBudget) update(id, { toldNoBudget: true })
  const note = chat.pendingNote // what Agent Hub did in this chat since the last turn (noteForNextTurn)
  if (note) update(id, { pendingNote: '' })
  const intro = chat.pendingIntro // a new session's summary of the old one (introForNextTurn)
  if (intro) update(id, { pendingIntro: '' })
  // what the session reads; the chat shows only text
  const said = [intro && `<agent-hub-summary>\n[Agent Hub, not the user]\n${intro}\n</agent-hub-summary>`, toldNoBudget && NO_BUDGET_MESSAGE, note && `[Agent Hub, not the user] Since your last turn: ${note}`, typed ? text : `${MARK}\n${text}`, files.filesNote(saved)].filter(Boolean).join('\n\n')
  const content = images.length
    ? [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), { type: 'text', text: said }]
    : said
  rt.inbox.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null })
  emit('items', { chatId: id, items: [{ id: randomUUID(), ts: Date.now(), kind: 'user', text, ...(typed ? {} : { auto: readMessage(`${MARK}\n${text}`).auto }), images: images.length, ...(saved.length ? { files: saved.map(f => f.name) } : {}) }] })
  update(id, { status: 'running', title: chat.title || text.slice(0, 60) })
  armTurn(id, rt)
}

function armTurn (id, rt) {
  clearTimeout(rt.turnTimer)
  // a kind may allow longer turns (a builder installs packages, builds, lints and tests in one turn)
  const minutes = kindOf(getChat(id)).maxTurnMinutes || config.limits.maxTurnMinutes
  rt.turnTimer = setTimeout(() => {
    rt.stopReason = `Stopped: turn ran longer than ${minutes} minutes`
    emit('items', { chatId: id, items: [{ id: randomUUID(), ts: Date.now(), kind: 'error', text: rt.stopReason }] })
    stop(id)
  }, minutes * 60e3)
}

// MCP servers of a running session, like /mcp in the CLI. A closed session has no live servers: the next
// message starts it again and every server connects afresh.
const mcpList = s => s.map(x => ({ name: x.name, status: x.status, ...(x.error ? { error: String(x.error).slice(0, 300) } : {}) }))

export async function mcpStatus (id) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  const rt = runtimes.get(id)
  if (!rt) return { running: false, mcp: chat.mcp || [] }
  const mcp = mcpList(await rt.q.mcpServerStatus())
  update(id, { mcp })
  return { running: true, mcp }
}

// Reconnect one server (or turn a disabled one back on), like /mcp → Reconnect in the CLI.
export async function reconnectMcp (id, name) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  const rt = runtimes.get(id)
  if (!rt) throw httpError(409, 'This session is closed. Send a message and every MCP server connects again.')
  const before = (await rt.q.mcpServerStatus()).find(x => x.name === name)
  if (!before) throw httpError(404, `No MCP server called ${name} in this session`)
  try {
    if (before.status === 'disabled') await rt.q.toggleMcpServer(name, true)
    else await rt.q.reconnectMcpServer(name)
  } catch (e) {
    await mcpStatus(id).catch(() => {})
    throw httpError(502, `${name} did not reconnect: ${e.message}`)
  }
  const { mcp } = await mcpStatus(id)
  return mcp.find(x => x.name === name) || { name, status: 'unknown' }
}

// The MCP page: every running session's servers in one list, like /mcp in the CLI but across sessions.
const within = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} gave no answer in ${ms / 1000} s`)), ms))])
const busy = chat => chat.status === 'running' || chat.status === 'waiting'

export async function mcpOverview () {
  const sessions = (await Promise.all([...runtimes.keys()].map(async id => {
    const chat = getChat(id)
    if (!chat) return null
    try {
      const mcp = mcpList(await within(runtimes.get(id).q.mcpServerStatus(), 8e3, 'The session'))
      update(id, { mcp })
      return { chat, mcp }
    } catch { return { chat, mcp: chat.mcp || [], stale: true } }
  }))).filter(Boolean)
  const byName = new Map()
  for (const { chat, mcp, stale } of sessions) {
    for (const m of mcp) {
      if (!byName.has(m.name)) byName.set(m.name, [])
      byName.get(m.name).push({ chatId: chat.id, title: chat.title, kind: chat.kind, busy: busy(chat), stale: !!stale, status: m.status, error: m.error })
    }
  }
  // nothing running: list what the latest session had, so the page shows the servers there are
  if (!sessions.length) {
    const last = chats.filter(c => c.mcp?.length).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
    for (const m of last?.mcp || []) byName.set(m.name, [])
  }
  return {
    sessions: sessions.map(({ chat }) => ({ chatId: chat.id, title: chat.title, kind: chat.kind, busy: busy(chat) })),
    servers: [...byName].map(([name, list]) => ({ name, connector: name.startsWith('claude.ai '), sessions: list }))
      .sort((a, b) => a.connector - b.connector || a.name.localeCompare(b.name))
  }
}

// Reconnect a server in one session (chatId), or in every running session that has it. Down servers are
// reconnected everywhere; restart: true also restarts connected ones, except in a session that is working
// right now, where a restart could break the tool call in progress (open that chat to restart it there).
export async function reconnectMcpEverywhere (name, { chatId, restart = false } = {}) {
  const ids = chatId ? [chatId] : [...runtimes.keys()]
  if (chatId && !runtimes.has(chatId)) throw httpError(409, 'This session is closed. Send a message and every MCP server connects again.')
  const results = []
  for (const id of ids) {
    const chat = getChat(id)
    const rt = runtimes.get(id)
    if (!chat || !rt) continue
    const cur = (await within(rt.q.mcpServerStatus(), 8e3, 'The session').catch(() => [])).find(x => x.name === name)
    if (!cur) continue
    const row = { chatId: id, title: chat.title }
    if (cur.status === 'connected' && !chatId && (!restart || busy(chat))) {
      results.push({ ...row, status: 'connected', ...(restart ? { skipped: 'working right now; restart it from that chat' } : {}) })
      continue
    }
    try {
      const s = await within(reconnectMcp(id, name), 120e3, name)
      results.push({ ...row, status: s.status, ...(s.error ? { error: s.error } : {}) })
    } catch (e) { results.push({ ...row, status: 'failed', error: e.message }) }
  }
  if (!results.length) throw httpError(409, `No running session has ${name}. Servers start with the next message in any chat.`)
  return results
}

// Something Agent Hub did in a chat outside the session (a commit, a posted reply): the session reads it at the start
// of its next turn, so it does not work from a stale picture.
// ---------- a new session for a long chat that went quiet (tasks.js freshIfStale) ----------

// The Claude session a chat runs in: its own id, until freshSession gives it a new one (the old ids stay in sessions,
// so the chat page still shows them)
const sessionOf = chat => chat.sessionId || chat.id

// How big the chat's conversation is (tokens the last step read) and when its last turn ended. Recorded after each
// turn; for a chat from before that, read once from the end of its session file.
export function contextOf (id) {
  const chat = getChat(id)
  if (!chat) return { tokens: 0, at: 0 }
  if (chat.contextTokens) return { tokens: chat.contextTokens, at: chat.lastTurnAt || 0 }
  const file = path.join(os.homedir(), '.claude', 'projects', chat.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionOf(chat)}.jsonl`)
  let tokens = 0
  let at = 0
  try {
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
    for (let i = lines.length - 1; i >= 0 && !tokens; i--) {
      if (!lines[i].includes('"usage"')) continue
      const m = JSON.parse(lines[i])
      const u = m.type === 'assistant' && m.message?.usage
      if (u) { tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); at = Date.parse(m.timestamp) || 0 }
    }
  } catch {}
  if (tokens) update(id, { contextTokens: tokens, lastTurnAt: chat.lastTurnAt || at })
  return { tokens, at: chat.lastTurnAt || at }
}

// Close the chat's session and start the next turn in a new one, in the same folder (the old one stays readable)
export async function freshSession (id) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  if (!chat.started) return false
  if (['running', 'waiting'].includes(chat.status)) throw httpError(409, 'The chat is working; a new session starts only between turns')
  await close(id)
  update(id, { sessions: [...new Set([...(chat.sessions || []), sessionOf(chat)])], sessionId: randomUUID(), started: false, forkFrom: undefined, contextTokens: 0 })
  return true
}

// Text the next turn starts with (a new session's summary), kept out of what the chat page shows
export function introForNextTurn (id, text) {
  if (getChat(id)) update(id, { pendingIntro: text })
}

export function noteForNextTurn (id, text) {
  const chat = getChat(id)
  if (chat) update(id, { pendingNote: [chat.pendingNote, text].filter(Boolean).join(' ') })
}
// A line in the chat from Agent Hub itself (not the session): shown live, not kept in the transcript.
export const postItem = (chatId, text, kind = 'text') => emit('items', { chatId, items: [{ id: randomUUID(), ts: Date.now(), kind, text }] })
export const isRunning = id => runtimes.has(id)
// A task's worktree removed after its PR merged: the chat stays readable, but no session can start in it again.
// A chat whose folder is gone (its worktree removed in a clean-up, or after its PR closed) comes back when it is
// needed: the worktree is made again at the same path on the chat's own local branch (agent/<first 8 of its id>, as
// createWorktree names it), so the session resumes there. Returns the branch when it brought it back, '' when the
// folder was there. Without it the SDK fails to start Claude with a misleading "binary failed to launch".
export async function ensureFolder (id) {
  const chat = getChat(id)
  if (!chat || fs.existsSync(chat.cwd)) return ''
  if (!chat.ownsWorktree) throw httpError(409, `This chat's folder ${chat.cwd} is gone, and it was not this chat's own worktree, so Agent Hub cannot bring it back. Start a new chat.`)
  const repo = repoOf(chat)
  const branch = `agent/${chat.id.slice(0, 8)}`
  if (!await git.hasBranch(repo, branch)) throw httpError(409, `This chat's worktree was removed and its branch ${branch} is gone too, so it cannot carry on. Start a new chat.`)
  await git.restoreWorktree(repo, chat.cwd, branch)
  await deps.link(chat.cwd, repo, { wait: false }).catch(e => console.warn(`deps: ${chat.cwd}:`, e.message))
  update(id, { worktreeRemoved: undefined })
  return branch
}

export function markWorktreeRemoved (id) {
  close(id)
  update(id, { worktreeRemoved: Date.now() })
}

export function stop (id) {
  const rt = runtimes.get(id)
  if (!rt) return
  rt.stopped = true
  releaseBrowser({ chatId: id })
  for (const a of approvals.values()) if (a.chatId === id) a.done({ behavior: 'deny', message: 'The user stopped this run.', interrupt: true })
  rt.q.interrupt().catch(e => console.warn('interrupt failed:', e.message))
}

function close (id) {
  const rt = runtimes.get(id)
  if (!rt) return Promise.resolve()
  rt.closing = true
  rt.inbox.close()
  rt.q.close()
  return rt.done
}

export function setModel (id, model) {
  update(id, { model })
  runtimes.get(id)?.q.setModel(model).catch(e => console.warn('setModel failed:', e.message))
}

export function setMode (id, permissionMode) {
  update(id, { permissionMode })
  runtimes.get(id)?.q.setPermissionMode(permissionMode).catch(e => console.warn('setPermissionMode failed:', e.message))
}

export const rename = (id, title) => update(id, { title })

// branch: put the worktree on that existing remote branch instead of a new one from the base branch.
// cwd: run in an existing folder (e.g. another chat's worktree) without owning it.
export async function createChat ({ title = '', repo: repoName, model, permissionMode, worktree, kind, branch, cwd: inDir, meta }) {
  const repo = config.repos.find(r => r.name === repoName)
  const id = randomUUID()
  const own = !!worktree && !inDir
  const cwd = inDir || (!worktree ? repo.path : branch ? await git.createWorktreeOnBranch(repo, id, branch) : await git.createWorktree(repo, id))
  // a new worktree gets the shared node_modules (deps.js) instead of a 10-minute npm ci; kinds with waitForDeps
  // (builders) wait for a first install, others link it only if it is ready
  if (own) await deps.link(cwd, repo, { wait: !!KINDS.get(kind)?.waitForDeps }).catch(e => console.warn(`deps: ${cwd}:`, e.message))
  const chat = { id, title, repo: repo.name, cwd, worktree: !!worktree || !!inDir, ownsWorktree: own, model, permissionMode, status: 'idle', started: false, costUsd: 0, createdAt: Date.now(), updatedAt: Date.now(), ...(kind ? { kind } : {}), ...(meta ? { meta } : {}) }
  chats.unshift(chat)
  persist()
  emit('chat', chat)
  return chat
}

export function forkChat (id) {
  const src = getChat(id)
  if (!src) throw httpError(404, 'Chat not found')
  const forkFrom = src.started ? sessionOf(src) : src.forkFrom
  if (!forkFrom) throw httpError(400, 'Nothing to fork yet — send a message first')
  // the fork's own session takes its id; the source's earlier sessions stay readable above it
  const chat = { ...src, id: randomUUID(), sessionId: undefined, title: `${src.title} (fork)`, ownsWorktree: false, forkFrom, started: false, status: 'idle', costUsd: 0, lastText: '', createdAt: Date.now(), updatedAt: Date.now() }
  chats.unshift(chat)
  persist()
  emit('chat', chat)
  return chat
}

export async function deleteChat (id, force) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  const removeTree = chat.ownsWorktree && fs.existsSync(chat.cwd) && !chats.some(c => c.id !== id && c.cwd === chat.cwd)
  if (removeTree && !force && await git.isDirty(chat.cwd)) throw httpError(409, 'The worktree has uncommitted changes. Delete anyway to discard them.')
  await close(id)
  if (removeTree) await git.removeWorktree(repoOf(chat), chat.cwd, force)
  files.removeChatFiles(id)
  chats = chats.filter(c => c.id !== id)
  persist()
  emit('chat_deleted', { id })
}

// everything said in a chat, over all its sessions, without the sub-agents: for a new session's summary and for looking
// something up in it. missing: sessions whose file is not on this computer.
export async function conversation (id) {
  const chat = getChat(id)
  if (!chat) return { items: [], missing: 0 }
  const items = []
  let missing = 0
  for (const s of new Set([...(chat.sessions || []), ...(chat.started ? [sessionOf(chat)] : [])])) {
    const got = (await getSessionMessages(s, { dir: chat.cwd }).catch(() => [])).flatMap(toItems)
    if (!got.length) missing++
    items.push(...got.filter(i => !i.sub && !i.compacted && ['user', 'text'].includes(i.kind)))
  }
  return { items, missing }
}

export async function history (id) {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  const sid = chat.started ? sessionOf(chat) : chat.forkFrom
  // a chat that went on in a new session (freshSession) shows its earlier sessions first, with a line between
  const ids = [...new Set([...(chat.sessions || []), ...(sid ? [sid] : [])])]
  const out = []
  for (const [i, s] of ids.entries()) {
    const items = (await getSessionMessages(s, { dir: chat.cwd }).catch(() => [])).flatMap(toItems)
    if (i && items.length) out.push({ id: `session:${s}`, ts: items[0].ts, kind: 'text', text: '**Agent Hub** · New session from here. The conversation above was long and had gone quiet, so the builder carries on from Agent Hub\'s summary of it (the task, its last report, commits and replies, your last messages) instead of re-reading all of it.' })
    out.push(...items)
  }
  return out.slice(-800)
}

export const diff = id => {
  const chat = getChat(id)
  if (!chat) throw httpError(404, 'Chat not found')
  return git.diff(chat.cwd, repoOf(chat))
}

export async function runQuickAction (label) {
  const qa = config.quickActions.find(q => q.label === label)
  if (!qa) throw httpError(404, `Quick action "${label}" not found`)
  const d = config.defaults
  const chat = await createChat({
    title: qa.label,
    repo: qa.repo || config.repos[0].name,
    model: qa.model || d.model,
    permissionMode: qa.permissionMode || d.permissionMode,
    worktree: qa.worktree ?? d.worktree
  })
  send(chat.id, qa.prompt, [], [], { typed: true }) // the user tapped it
  return chat
}

export function startScheduler () {
  let last = ''
  setInterval(() => {
    const now = new Date()
    const hm = now.toTimeString().slice(0, 5)
    if (last === hm) return
    last = hm
    for (const s of config.schedules) {
      if (s.at.includes(hm) && (!s.days || s.days.includes(now.getDay()))) {
        runQuickAction(s.action).catch(e => console.error(`schedule "${s.action}" failed:`, e.message))
      }
    }
  }, 15e3)
}

export const guardForTests = guard // the PreToolUse hook, for tests
