import express from 'express'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as agent from './agent.js'
import * as board from './board.js'
import * as brain from './brain/index.js'
import * as files from './files.js'
import * as logins from './logins.js'
import * as usage from './usage.js'
import { config, dataDir, permissionModes, root } from './config.js'
import { notify, subscribe, vapidPublicKey } from './notify.js'
import './pipewatch.js'
import * as ppl from './ppl.js'
import './prwatch.js'
import * as tasks from './tasks.js'
import { load, save, tail } from './store.js'
import { watchers } from './watcher.js'

const app = express()
app.set('trust proxy', 'loopback')
app.disable('x-powered-by')
// a message carries up to 4 images and up to 40 MB of files, as base64
app.use(express.json({ limit: '60mb' }))

const SESSION_DAYS = 30
let sessions = load('sessions.json', {})
const cookieOf = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(([k]) => k)).ah_session
const authed = req => (sessions[cookieOf(req)] || 0) > Date.now()
const sha = s => createHash('sha256').update(String(s)).digest()

const failures = new Map()
app.post('/api/login', (req, res) => {
  const f = failures.get(req.ip) || { n: 0, until: 0 }
  if (f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts — try again in 15 minutes' })
  if (!timingSafeEqual(sha(req.body?.password), sha(process.env.APP_PASSWORD))) {
    failures.set(req.ip, { n: f.n + 1, until: f.n + 1 >= 5 ? Date.now() + 15 * 60e3 : 0 })
    return res.status(401).json({ error: 'Wrong password' })
  }
  failures.delete(req.ip)
  const token = randomBytes(32).toString('hex')
  sessions = Object.fromEntries(Object.entries(sessions).filter(([, exp]) => exp > Date.now()))
  sessions[token] = Date.now() + SESSION_DAYS * 864e5
  save('sessions.json', sessions)
  const secure = req.secure ? '; Secure' : ''
  res.setHeader('Set-Cookie', `ah_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`)
  res.json({ ok: true })
})

// "The laptop was opened": scripts/on-open.ps1 calls this at sign-in, unlock and wake, with the key it
// reads from data/brain/presence.key. It can only say "the user is here"; it returns nothing.
const presenceFile = path.join(dataDir, 'brain', 'presence.key')
if (!fs.existsSync(presenceFile)) fs.writeFileSync(presenceFile, randomBytes(24).toString('hex'), { mode: 0o600 })
const presenceKey = fs.readFileSync(presenceFile, 'utf8').trim()
app.post('/api/presence', (req, res) => {
  if (!timingSafeEqual(sha(req.get('x-presence-key') || ''), sha(presenceKey))) return res.status(401).json({ error: 'Wrong presence key' })
  brain.touch('laptop')
  res.json({ ok: true })
})

app.use('/api', (req, res, next) => {
  if (!authed(req)) return res.status(401).json({ error: 'Not signed in' })
  if (req.method !== 'GET' && req.get('x-agent-hub') !== '1') return res.status(403).json({ error: 'Missing x-agent-hub header' })
  if (req.path !== '/events') brain.touch('app') // you opened or used Agent Hub
  next()
})

app.post('/api/logout', (req, res) => {
  delete sessions[cookieOf(req)]
  save('sessions.json', sessions)
  res.setHeader('Set-Cookie', 'ah_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0')
  res.json({ ok: true })
})

const dist = path.join(root, 'dist')
const buildId = () => { try { return fs.statSync(path.join(dist, 'index.html')).mtimeMs } catch { return 0 } }

app.get('/api/me', (req, res) => res.json({
  build: buildId(),
  vapidPublicKey,
  repos: config.repos.map(r => r.name),
  models: config.models,
  modes: permissionModes,
  defaults: config.defaults,
  quickActions: config.quickActions.map(({ label, icon }) => ({ label, icon })),
  usage: { today: agent.spentToday() },
  watchers: [...watchers.values()].map(w => w.status()),
  brain: brain.status(),
  tasks: tasks.status()
}))

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  const send = e => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`)
  res.write(': connected\n\n')
  const ping = setInterval(() => res.write(': ping\n\n'), 25e3)
  agent.bus.on('event', send)
  req.on('close', () => { clearInterval(ping); agent.bus.off('event', send) })
})

const MODES = permissionModes.map(m => m.value)
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const bad = msg => { throw agent.httpError(400, msg) }
const str = (v, max, name) => typeof v === 'string' && v.length <= max ? v : bad(`${name} must be a string up to ${max} characters`)
const check = {
  repo: v => config.repos.some(r => r.name === v) ? v : bad('Unknown repo'),
  model: v => config.models.some(m => m.value === v) ? v : bad('Unknown model'),
  mode: v => MODES.includes(v) ? v : bad('Unknown permission mode'),
  text: v => str(v, 100_000, 'text').trim() || bad('Message is empty'),
  images: v => {
    if (v === undefined) return []
    if (!Array.isArray(v) || v.length > 4) bad('Up to 4 images')
    return v.map(i => IMAGE_TYPES.includes(i?.mediaType) && typeof i.data === 'string' && i.data.length < 7_000_000 && /^[A-Za-z0-9+/=]+$/.test(i.data)
      ? { mediaType: i.mediaType, data: i.data }
      : bad('Images must be png/jpeg/gif/webp base64 under 5 MB'))
  },
  // any other file the user attaches (PDF, sheet, document, log): saved on this machine for the agent to read
  files: v => {
    if (v === undefined) return []
    if (!Array.isArray(v) || v.length > MAX_FILES) bad(`Up to ${MAX_FILES} files`)
    let total = 0
    const out = v.map(f => {
      if (!(typeof f?.name === 'string' && f.name.trim() && f.name.length <= 200 && typeof f.data === 'string' && /^[A-Za-z0-9+/=]*$/.test(f.data))) bad('Each file needs a name and base64 data')
      const bytes = Math.floor(f.data.length * 3 / 4)
      if (bytes > files.MAX_FILE_MB * 1024 ** 2) bad(`${f.name} is over ${files.MAX_FILE_MB} MB`)
      total += bytes
      return { name: f.name, mediaType: typeof f.mediaType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(f.mediaType) ? f.mediaType : 'application/octet-stream', data: f.data }
    })
    if (total > MAX_FILES_MB * 1024 ** 2) bad(`Files over ${MAX_FILES_MB} MB in all`)
    return out
  }
}
const MAX_FILES = 10
const MAX_FILES_MB = 40
// a message may be only attachments; the chat then shows this as its text
const attachedText = (text, n) => typeof text === 'string' && text.trim() ? check.text(text) : n ? `See the attached ${n > 1 ? 'files' : 'file'}.` : check.text(text)
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).then(out => res.json(out ?? { ok: true }), next)

app.get('/api/chats', wrap(() => agent.listChats()))

app.post('/api/chats', wrap(async req => {
  const b = req.body || {}
  const chat = await agent.createChat({
    title: b.title === undefined ? '' : str(b.title, 200, 'title'),
    repo: check.repo(b.repo),
    model: check.model(b.model),
    permissionMode: check.mode(b.permissionMode),
    worktree: b.worktree === true
  })
  if (b.text) agent.send(chat.id, check.text(b.text), check.images(b.images), check.files(b.files), { typed: true })
  return chat
}))

app.post('/api/quick-actions', wrap(req => agent.runQuickAction(str(req.body?.label, 200, 'label'))))

app.patch('/api/chats/:id', wrap(req => {
  const b = req.body || {}
  if (!agent.getChat(req.params.id)) throw agent.httpError(404, 'Chat not found')
  if (b.title !== undefined) agent.rename(req.params.id, str(b.title, 200, 'title'))
  if (b.model !== undefined) agent.setModel(req.params.id, check.model(b.model))
  if (b.permissionMode !== undefined) agent.setMode(req.params.id, check.mode(b.permissionMode))
  return agent.getChat(req.params.id)
}))

app.delete('/api/chats/:id', wrap(req => agent.deleteChat(req.params.id, req.query.force === '1')))
app.post('/api/chats/:id/fork', wrap(req => agent.forkChat(req.params.id)))
app.get('/api/chats/:id/messages', wrap(req => agent.history(req.params.id)))
// in a task's chat, "commit and push", "post the reply" and "open the PR" are done by Agent Hub (tasks.js), not sent to the builder
app.post('/api/chats/:id/messages', wrap(async req => {
  const images = check.images(req.body?.images)
  const uploads = check.files(req.body?.files)
  const attached = images.length + uploads.length
  const text = attachedText(req.body?.text, attached)
  // a worktree removed in a clean-up (or after its PR closed) comes back on the chat's own branch when the user writes
  const back = await agent.ensureFolder(req.params.id)
  if (back) agent.postItem(req.params.id, `**Agent Hub** · This chat's worktree was removed earlier. It is back at the same place on its branch ${back}, so the conversation carries on.`)
  if (!attached && await tasks.command(req.params.id, text)) return { ok: true, handled: true }
  // a task chat with a long conversation that went quiet goes on in a new session from Agent Hub's summary
  await tasks.freshIfStale(req.params.id).catch(e => console.warn(`fresh session for ${req.params.id}:`, e.message))
  tasks.youWrote(req.params.id, text) // the score covers the builder's work up to here; an answer chat rewrites its reply (tasks.js)
  return agent.send(req.params.id, text, images, uploads, { typed: true })
}))
app.post('/api/chats/:id/stop', wrap(req => agent.stop(req.params.id)))
app.get('/api/chats/:id/mcp', wrap(req => agent.mcpStatus(req.params.id)))
app.post('/api/chats/:id/mcp/reconnect', wrap(req => agent.reconnectMcp(req.params.id, check.text(req.body?.name))))
app.get('/api/mcp', wrap(() => agent.mcpOverview()))
app.post('/api/mcp/reconnect', wrap(req => agent.reconnectMcpEverywhere(check.text(req.body?.name), { chatId: req.body?.chatId ? String(req.body.chatId) : undefined, restart: req.body?.restart === true })))
app.get('/api/chats/:id/diff', wrap(req => agent.diff(req.params.id)))

app.get('/api/approvals', wrap(() => agent.listApprovals()))
app.post('/api/approvals/:id', wrap(req => {
  const b = req.body || {}
  if (!['allow', 'always', 'deny'].includes(b.decision)) bad('decision must be allow, always or deny')
  const answers = b.answers === undefined ? undefined
    : b.answers && typeof b.answers === 'object' && Object.values(b.answers).every(v => typeof v === 'string') ? b.answers : bad('answers must map question → answer')
  agent.decide(req.params.id, { decision: b.decision, message: b.message === undefined ? undefined : str(b.message, 2000, 'message'), answers })
}))

const watcherOf = req => watchers.get(req.params.key) || (() => { throw agent.httpError(404, 'No such watcher') })()
app.get('/api/watchers/:key', wrap(req => watcherOf(req).status()))
app.post('/api/watchers/:key', wrap(req => typeof req.body?.enabled === 'boolean' ? watcherOf(req).setEnabled(req.body.enabled) : bad('enabled must be true or false')))
app.post('/api/watchers/:key/check', wrap(req => watcherOf(req).check()))

// the task flow (tasks.js): a chat and a worktree per task; commit, replies and PRs only on the user's tap
const taskId = req => req.params.id
const opt = (v, max, name) => v === undefined ? undefined : str(v, max, name)
app.get('/api/tasks', wrap(() => tasks.status()))
// the tickets dashboard: where each of the user's tickets is, from Jira, the tasks, the PRs and their pipelines
app.get('/api/board', wrap(() => board.build(tasks.boardData())))
app.get('/api/tasks/report', wrap(req => tasks.report(req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : undefined)))
app.post('/api/tasks/poll', wrap(() => tasks.pollNow()))
app.post('/api/tasks/:id/start', wrap(req => tasks.start(taskId(req), { mode: req.body?.mode === 'investigate' ? 'investigate' : 'build' })))
app.post('/api/tasks/clear-replies', wrap(req => Array.isArray(req.body?.ids) && req.body.ids.length <= 500 && req.body.ids.every(x => typeof x === 'string') ? tasks.clearReplies(req.body.ids) : bad('ids must be a list of task ids')))
app.post('/api/tasks/stop-all', wrap(() => tasks.stopAll()))
app.post('/api/tasks/resume-all', wrap(() => tasks.resumeAll()))
app.post('/api/tasks/:id/stop', wrap(req => tasks.stopTask(taskId(req))))
app.post('/api/tasks/:id/close', wrap(req => tasks.dismiss(taskId(req))))
app.post('/api/tasks/:id/complete', wrap(req => ({ message: tasks.complete(taskId(req)) })))
app.get('/api/tasks/:id/jira', wrap(req => tasks.jiraStatus(taskId(req))))
app.get('/api/tasks/:id/scorecard', wrap(req => tasks.scorecard(taskId(req))))
app.post('/api/tasks/:id/jira', wrap(async req => ({ message: await tasks.jiraMove(taskId(req), str(req.body?.transition, 20, 'transition')) })))
app.post('/api/tasks/:id/commit', wrap(async req => ({ message: await tasks.commitPush(taskId(req), { message: opt(req.body?.message, 2000, 'message'), force: req.body?.force === true }) })))
app.post('/api/tasks/:id/reply', wrap(async req => {
  const replies = req.body?.replies === undefined ? undefined
    : Array.isArray(req.body.replies) && req.body.replies.every(r => typeof r?.id === 'string' && typeof r?.text === 'string' && r.text.length <= 20_000) ? req.body.replies.map(r => ({ id: r.id, text: r.text })) : bad('replies must be a list of { id, text }')
  return { message: await tasks.postReplies(taskId(req), { replies }) }
}))
app.post('/api/tasks/:id/ship', wrap(async req => ({ message: await tasks.ship(taskId(req), { force: req.body?.force === true }) })))
app.post('/api/tasks/:id/team', wrap(async req => ({ message: await tasks.tellTeam(taskId(req), { text: opt(req.body?.text, 4000, 'text') }) })))
app.post('/api/tasks/:id/remove-worktree', wrap(async req => ({ message: await tasks.removeWorktree(taskId(req)) })))
// the answer agent: a question typed here, the reply sent to whoever asked in Google Chat (only on the user's tap),
// and Start builder with what it found
app.post('/api/tasks/ask', wrap(req => tasks.ask({ text: str(req.body?.text, 4000, 'text') })))
app.post('/api/tasks/:id/chat-reply', wrap(async req => ({ message: await tasks.sendAskReply(taskId(req), { text: opt(req.body?.text, 4000, 'text') }) })))
app.post('/api/tasks/:id/builder', wrap(async req => ({ message: await tasks.askToBuilder(taskId(req), { ticket: opt(req.body?.ticket, 30, 'ticket'), pr: Number(req.body?.pr) > 0 ? Math.floor(Number(req.body.pr)) : undefined, mode: ['build', 'investigate'].includes(req.body?.mode) ? req.body.mode : undefined }) })))
app.post('/api/tasks/:id/local', wrap(async req => ({ message: await tasks.bringToLocal(taskId(req), { stash: req.body?.stash === true }) })))
app.post('/api/tasks/:id/pr', wrap(async req => ({ message: await tasks.openPr(taskId(req), { title: opt(req.body?.title, 500, 'title'), description: opt(req.body?.description, 20_000, 'description') }) })))
app.post('/api/tickets/:key/start', wrap(req => /^[A-Z][A-Z0-9]+-\d+$/.test(req.params.key) ? tasks.startTicket(req.params.key, { mode: req.body?.mode === 'investigate' ? 'investigate' : 'build' }) : bad('Not a ticket key')))

app.get('/api/brain', wrap(() => brain.status()))
app.post('/api/brain', wrap(req => typeof req.body?.enabled === 'boolean' ? brain.setEnabled(req.body.enabled) : bad('enabled must be true or false')))
app.post('/api/brain/start', wrap(() => brain.startDay('manual')))
app.post('/api/brain/go', wrap(req => brain.go(Array.isArray(req.body?.taskIds) ? req.body.taskIds.map(String) : undefined)))
app.post('/api/brain/wrapup', wrap(() => brain.wrapUp()))
app.post('/api/brain/wrapup/update', wrap(() => brain.updateWrapUp()))
const reasonOf = req => req.body?.reason === undefined ? '' : str(req.body.reason, 500, 'reason').trim()
app.post('/api/brain/tasks/:id/drop', wrap(req => brain.dropTask(req.params.id, reasonOf(req))))
app.post('/api/brain/drafts/:id/send', wrap(req => brain.sendDraft(req.params.id, req.body?.text === undefined ? undefined : str(req.body.text, 20_000, 'text'), { unverified: req.body?.unverified === true })))
app.post('/api/brain/drafts/:id/discard', wrap(req => brain.discardDraft(req.params.id, reasonOf(req))))
app.post('/api/brain/standup', wrap(req => brain.postStandup(req.body?.text === undefined ? undefined : str(req.body.text, 5000, 'text'), req.body?.target === undefined ? undefined : str(req.body.target, 500, 'target'))))
app.post('/api/brain/cleanup', wrap(req => Array.isArray(req.body?.paths) && req.body.paths.every(p => typeof p === 'string') ? brain.removeWorktrees(req.body.paths) : bad('paths must be a list of worktree paths')))
app.delete('/api/brain/lessons/:id', wrap(req => brain.deleteLesson(req.params.id)))
// every sign-in Agent Hub depends on, whether it works now, and the fix (?refresh=1 checks again)
app.get('/api/logins', wrap(req => logins.health({ refresh: req.query.refresh === '1', googleReader: brain.status().readers?.google })))
// real token use from Claude Code's session logs: the One Brain flow by role, against manual sessions
app.get('/api/usage/report', wrap(req => {
  const days = Number(req.query.days ?? 14)
  if (!(days >= 1 && days <= 90)) bad('days must be 1–90')
  return usage.report({ days })
}))
// the learner reads the reviews of your PRs from the last `days` (1–90), at most `maxPrs` (1–20) PRs
app.post('/api/brain/learn', wrap(req => {
  const days = Number(req.body?.days ?? 30)
  const maxPrs = Number(req.body?.maxPrs ?? 8)
  if (!(days >= 1 && days <= 90) || !(maxPrs >= 1 && maxPrs <= 20)) bad('days must be 1–90 and maxPrs 1–20')
  return brain.learnFromHistory({ days, maxPrs })
}))

// PPL sign-in: PPL emails a code, you type it here; the new token is saved for the connector and Agent Hub.
const pplError = e => { throw agent.httpError(e.status && e.status < 500 ? 400 : 502, e.message) }
app.post('/api/ppl/code', wrap(req => ppl.requestCode(str(req.body?.email, 200, 'email').trim()).then(message => ({ message }), pplError)))
app.post('/api/ppl/login', wrap(async req => {
  await ppl.signIn(str(req.body?.email, 200, 'email').trim(), str(req.body?.code, 20, 'code')).catch(pplError)
  return brain.status()
}))
app.post('/api/ppl/check', wrap(async () => { await ppl.check(); return brain.status() }))

app.post('/api/push/subscribe', wrap(req => {
  const s = req.body?.subscription
  if (!/^https:\/\//.test(s?.endpoint) || typeof s?.keys?.p256dh !== 'string' || typeof s?.keys?.auth !== 'string') bad('Invalid push subscription')
  subscribe({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } })
}))
app.post('/api/push/test', wrap(() => notify({ title: 'agent-hub', body: 'Notifications are working.' })))
app.get('/api/audit', wrap(() => tail('audit.jsonl', 300)))
// the Jira mention watcher (mentions.js): its state, and a check now
app.get('/api/mentions', wrap(() => tasks.mentionStatus()))
app.post('/api/mentions/check', wrap(() => tasks.checkMentionsNow()))
// triage of unassigned bugs (triage.js): its state, and a check now
app.get('/api/triage', wrap(() => tasks.triageStatus()))
app.post('/api/triage/check', wrap(() => tasks.checkTriageNow()))

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }))
app.use((err, req, res, next) => {
  if (!err.status) console.error(err)
  res.status(err.status || 500).json({ error: err.status ? err.message : `Server error: ${err.message}` })
})

// The presentation page (docs/agentic-flow.html), served here so its "Live stats" section can read this server's
// API with the browser's Agent Hub sign-in. Read on every request, so it is always the current version.
app.get('/flow', (req, res) => {
  const page = fs.readFileSync(path.join(root, 'docs', 'agentic-flow.html'), 'utf8')
  res.type('html').send(`<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<style>body{margin:0}img{max-width:100%}[hidden]{display:none!important}</style>\n</head>\n<body>\n${page}\n</body>\n</html>\n`)
})

if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false }))
  app.get('/{*any}', (req, res) => res.sendFile(path.join(dist, 'index.html')))
}

if (!process.env.ANTHROPIC_API_KEY) console.warn('No ANTHROPIC_API_KEY set — sessions will use the Claude Code login on this machine')
agent.startScheduler()
try { files.pruneJira() } catch (e) { console.warn('could not clear old Jira attachments:', e.message) }
for (const w of watchers.values()) w.start()
brain.startBrain()
tasks.startTasks()
app.listen(config.port, config.host, () => console.log(`agent-hub on http://${config.host}:${config.port}${fs.existsSync(dist) ? '' : ' (no dist/ yet — run npm run build, or npm run web for the dev UI)'}`))
  // Another Agent Hub already has the port: stop, rather than keep a second Brain and second watchers running unseen.
  .on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use (Agent Hub is probably running already); exiting.` : e.message)
    process.exit(1)
  })
