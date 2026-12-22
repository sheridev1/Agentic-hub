import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const root = path.resolve(import.meta.dirname, '..')
try { process.loadEnvFile(path.join(root, '.env')) } catch (e) { if (e.code !== 'ENOENT') throw e }

const home = p => path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()))
// AGENT_HUB_CONFIG and AGENT_HUB_DATA: another config file and data folder (the tests use them, so they never touch yours)
const raw = JSON.parse(fs.readFileSync(process.env.AGENT_HUB_CONFIG || path.join(root, 'config.json'), 'utf8'))
export const dataDir = process.env.AGENT_HUB_DATA || path.join(root, 'data')

if ((process.env.APP_PASSWORD || '').length < 8) throw new Error('APP_PASSWORD is missing or shorter than 8 characters — copy .env.example to .env and fill it in')

const compile = list => (list || []).map(r => ({ ...r, toolRe: new RegExp(r.tool), matchRe: new RegExp(r.match || '', 'i') }))

export const config = {
  ...raw,
  worktreesDir: home(raw.worktreesDir),
  repos: raw.repos.map(r => ({ remote: 'origin', ...r, path: home(r.path) })),
  rules: { deny: compile(raw.rules?.deny), ask: compile(raw.rules?.ask) },
  schedules: raw.schedules || [],
  quickActions: raw.quickActions || [],
  prWatch: { repo: raw.repos[0]?.name, intervalMinutes: 5, roles: ['author'], model: raw.defaults?.model, ...raw.prWatch },
  // previewUrl: your PR preview link with {ticket} for the lower-case ticket key found in the branch name by ticketPattern
  // The one-brain day (server/brain). newDayAfterHours: a new day starts when you show up on a new date after
  // at least this long away (opening the laptop on a new date always starts one).
  // Who the user is in Jira. The Atlassian connector belongs to the Claude account, which may be shared
  // or switched by cswap, so it can be signed in as someone else: queries use this account id instead.
  jira: { site: 'https://fams.atlassian.net', accountId: '', name: '', ...raw.jira },
  // Claude in Chrome for agents: your own signed-in Chrome. kinds: which chats get it ("chat" = your normal
  // chats). Agents that must never post may look at any page but click, type or run scripts only on
  // interactiveHosts ("*.example.com" matches subdomains).
  chrome: {
    enabled: false,
    kinds: ['brain-builder', 'brain-qa', 'chat'],
    ...raw.chrome,
    interactiveHosts: raw.chrome?.interactiveHosts || ['*.preview.fams.dev', 'localhost', '127.0.0.1']
  },
  // Your PPL connector (ppl-mcp) for the attendance day log; location = PPL location id or part of its title.
  ppl: { location: '', ...raw.ppl, path: raw.ppl?.path ? home(raw.ppl.path) : '' },
  brain: {
    repo: raw.repos[0]?.name,
    newDayAfterHours: 3,
    jira: true,
    google: true,
    googleEveryMinutes: 5,
    maxTasksPerDay: 6,
    eventDelaySeconds: 90,
    ...raw.brain,
    previewChecks: { enabled: true, maxPerDay: 4, ...raw.brain?.previewChecks },
    models: { brain: 'claude-opus-5-5', builder: 'claude-opus-5-5', verifier: 'claude-sonnet-5-5', checker: 'claude-sonnet-5-5', reader: 'claude-haiku-5-5', qa: 'claude-opus-5-5', learner: 'claude-opus-5-5', ...raw.brain?.models }
  },
  pipelineWatch: { repo: raw.repos[0]?.name, intervalMinutes: 3, roles: ['author'], model: raw.defaults?.model, autoResume: true, previewUrl: '', ticketPattern: '[a-zA-Z][a-zA-Z0-9]*-[0-9]+', stuckMinutes: 45, ...raw.pipelineWatch }
}

export const permissionModes = [
  { value: 'default', label: 'Ask me' },
  { value: 'acceptEdits', label: 'Auto-accept edits' },
  { value: 'auto', label: 'Auto (classifier)' },
  { value: 'plan', label: 'Plan / read-only' }
]

for (const r of config.repos) if (!fs.existsSync(r.path)) throw new Error(`Repo path not found: ${r.path}`)
for (const s of config.schedules) {
  if (!Array.isArray(s.at) || !config.quickActions.some(q => q.label === s.action)) throw new Error(`Bad schedule ${JSON.stringify(s)}: needs "at": ["HH:MM"] and an "action" matching a quickActions label`)
}
for (const name of ['prWatch', 'pipelineWatch']) {
  const w = config[name]
  if (!config.repos.some(r => r.name === w.repo)) throw new Error(`${name}.repo "${w.repo}" is not in repos`)
  if (!(w.intervalMinutes >= 1)) throw new Error(`${name}.intervalMinutes must be at least 1`)
  if (!w.roles?.length || w.roles.some(r => !['author', 'reviewer'].includes(r))) throw new Error(`${name}.roles must list "author" and/or "reviewer"`)
}
if (!config.repos.some(r => r.name === config.brain.repo)) throw new Error(`brain.repo "${config.brain.repo}" is not in repos`)
for (const [role, m] of Object.entries(config.brain.models)) if (!config.models.some(x => x.value === m)) throw new Error(`brain.models.${role} "${m}" is not in models`)
if (config.pipelineWatch.previewUrl && !config.pipelineWatch.previewUrl.includes('{ticket}')) throw new Error('pipelineWatch.previewUrl must contain {ticket}')
fs.mkdirSync(config.worktreesDir, { recursive: true })
