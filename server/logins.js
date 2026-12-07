// Login health for the Team page: each sign-in Agent Hub depends on, whether it works right now, and the fix.
// Checked on request and kept for 10 minutes; nothing here writes anywhere.
import * as bitbucket from './bitbucket.js'
import { config } from './config.js'
import * as jira from './jira.js'
import * as ppl from './ppl.js'

let cache = null

async function jiraHealth () {
  if (!jira.hasToken()) return { ok: false, state: 'not set', fix: 'Add JIRA_API_TOKEN to .env so worklogs post as you (README → One Brain)' }
  try {
    const me = await jira.whoAmI()
    return me.isConfigured
      ? { ok: true, state: `works, as ${me.name}` }
      : { ok: false, state: `works, but as ${me.name}, not ${config.jira.name}`, fix: 'Use a token created while signed in to Atlassian as yourself' }
  } catch (e) { return { ok: false, state: e.message, fix: 'Check JIRA_API_TOKEN in .env, or create a new token' } }
}

function pplHealth () {
  const p = ppl.status()
  if (!p.enabled) return { ok: null, state: 'not set up' }
  if (p.ok === false) return { ok: false, state: 'sign-in expired', fix: 'Sign in again from the PPL card in Needs you' }
  if (p.ok) return { ok: true, state: `works${p.name ? `, as ${p.name}` : ''}` }
  return { ok: null, state: p.error ? `could not check: ${p.error}` : 'not checked yet' }
}

function googleHealth (reader) {
  if (!reader) return { ok: null, state: 'not checked yet' }
  if (!reader.ok) return { ok: false, state: reader.error || 'failed', fix: 'Run node mcp/gchat.js auth in the agent-hub folder' }
  if (reader.missing?.length) return { ok: false, state: `signed in, but missing: ${reader.missing.join(', ')}`, fix: 'Run node mcp/gchat.js auth in the agent-hub folder and allow every permission' }
  return { ok: true, state: 'works' }
}

// googleReader: the Google reader's last result (brain status), which already knows the missing permissions
const withLive = (data, googleReader) => ({
  ...data,
  items: [
    ...data.items,
    { key: 'google', label: 'Google Chat & Calendar', what: 'DMs, @mentions, meetings', ...googleHealth(googleReader) },
    { key: 'ppl', label: 'PPL', what: 'Attendance day log', ...pplHealth() }
  ]
})
export async function health ({ refresh = false, googleReader } = {}) {
  if (!refresh && cache && Date.now() - cache.at < 10 * 60e3) return withLive(cache.data, googleReader)
  const repo = config.repos.find(r => r.name === config.prWatch.repo)
  const [bb, jiraState] = await Promise.all([
    bitbucket.slugOf(repo).then(slug => bitbucket.loginHealth(slug))
      .catch(e => ({ apiToken: { ok: false, state: e.message }, gitLogin: { ok: false, state: e.message } })),
    jiraHealth()
  ])
  const data = {
    at: Date.now(),
    items: [
      { key: 'bitbucketApi', label: 'Bitbucket API token', what: 'Never expires; tried first; the only login that can resume pipelines', ...bb.apiToken },
      { key: 'bitbucketGit', label: 'Bitbucket Git login', what: 'Pull requests when the token cannot; expires after idle hours', ...bb.gitLogin },
      { key: 'jira', label: 'Jira token', what: 'Worklogs and ticket checks, as you', ...jiraState },
      { key: 'atlassian', label: 'Atlassian connector', what: 'Lives in each Claude account', ok: null, state: 'Cannot be checked from Agent Hub', fix: 'In claude.ai → Settings → Connectors, connect "Atlassian MCP" as yourself on every account cswap uses' }
    ]
  }
  cache = { at: Date.now(), data }
  return withLive(data, googleReader)
}
