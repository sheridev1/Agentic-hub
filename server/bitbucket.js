import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const API = 'https://api.bitbucket.org/2.0'
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
const ROLE_FIELD = { author: 'author.uuid', reviewer: 'reviewers.uuid' }
const NO_AUTH = 'No Bitbucket login found. Sign in once from a terminal with: git ls-remote https://bitbucket.org/<workspace>/<repo>.git (Git Credential Manager opens the browser), or set BITBUCKET_EMAIL and BITBUCKET_API_TOKEN in .env'

// Logins to try, in order; each returns an Authorization header value (never log or print it).
// 1. An Atlassian API token in .env (BITBUCKET_EMAIL + BITBUCKET_API_TOKEN, Basic auth), if set.
// 2. The OAuth token Git Credential Manager stores for bitbucket.org, sent as Bearer: the same login
//    Claude Code's ai-developer and branch-pr-creator agents use (GCM refreshes it when it expires).
//    It can read and write pull requests but not Pipelines, so pipeline calls need (1).
// A request the first login is not allowed to make (401/403) is retried with the next one.
function logins () {
  const { BITBUCKET_EMAIL: email, BITBUCKET_API_TOKEN: apiToken } = process.env
  return [
    ...(email && apiToken ? [async () => `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`] : []),
    Object.assign(() => gitCredential(), { git: true })
  ]
}

// The Git login: one lookup at a time, reused for 5 minutes (each watcher check and agent call would otherwise start
// Git Credential Manager again). Never interactive: a sign-in window must not pop up from the background.
let cachedGit = null
function gitCredential () {
  if (cachedGit && Date.now() - cachedGit.at < 5 * 60e3) return cachedGit.promise
  const promise = fillOnce().catch(e => { cachedGit = null; throw e })
  cachedGit = { at: Date.now(), promise }
  return promise
}
const forgetGit = () => { cachedGit = null }
// Git Credential Manager runs under git and keeps the pipes open while it waits, so a timeout kills the whole tree.
const killTree = pid => { try { process.platform === 'win32' ? spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }) : process.kill(pid) } catch {} }
function fillOnce () {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['credential', 'fill'], { env, windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    // It normally answers in about 3 s; with the laptop short of memory it has taken over 20 s while the login was
    // fine, so a slow answer counts as passing (like a network drop) and the watcher alerts only if it repeats
    const timer = setTimeout(() => {
      killTree(child.pid)
      reject(Object.assign(new Error(`${NO_AUTH} (Git Credential Manager did not answer in 45 s: the laptop may be too busy, or the Git login has expired)`), { network: true }))
    }, 45e3)
    child.on('error', e => { clearTimeout(timer); reject(new Error(`${NO_AUTH} (${e.message})`)) })
    child.on('close', code => {
      clearTimeout(timer)
      const pass = out.match(/^password=(.+)$/m)?.[1]
      if (pass) resolve(`Bearer ${pass}`)
      else reject(gcmFailure(err, code))
    })
    child.stdin.end('protocol=https\nhost=bitbucket.org\n\n')
  })
}

// Git Credential Manager checks the stored login with Bitbucket before it answers, so a network drop there ("fatal: An
// error occurred while sending the request") is not a missing login: it is marked network, and a watcher alerts only
// if the next check fails too (exported for tests)
export function gcmFailure (stderr, code) {
  const why = String(stderr || `git exited with ${code}`).trim().split('\n')[0]
  const net = /error occurred while sending the request|timed? ?out|could not resolve|unable to connect|no such host|network|connection (was )?(reset|refused|closed|aborted)/i.test(String(stderr || ''))
  return net
    ? Object.assign(new Error(`Could not reach Bitbucket to check the Git login (a network drop, not a missing login): ${why}`), { network: true })
    : new Error(`${NO_AUTH} (${why})`)
}

async function request (auth, url, { method = 'GET', body } = {}) {
  const full = new URL(url.startsWith('https://') ? url : API + url.replace(/^\/?(2\.0\/)?/, '/'))
  if (full.host !== 'api.bitbucket.org') throw new Error(`Refusing to send Bitbucket credentials to ${full.host}`)
  let res
  // A dropped connection ("fetch failed": no answer at all) is retried twice for reads. A write is retried only when the
  // connection never opened (connect timeout, DNS, refused): then nothing reached Bitbucket, so it cannot post twice.
  // A write that failed after connecting is never resent.
  const neverSent = e => /^(UND_ERR_CONNECT_TIMEOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/.test(e.cause?.code || '')
  for (let attempt = 0; !res; attempt++) {
    try {
      res = await fetch(full, {
        method,
        // JSON first; step logs and diffs are plain text and answer 406 to a JSON-only Accept
        headers: { Authorization: auth, Accept: 'application/json, text/plain;q=0.9, */*;q=0.8', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body,
        signal: AbortSignal.timeout(30e3)
      })
    } catch (e) {
      if ((method === 'GET' || neverSent(e)) && attempt < 2) { await new Promise(resolve => setTimeout(resolve, attempt ? 6e3 : 2e3)); continue }
      const code = e.cause?.code || (e.name === 'TimeoutError' ? 'no answer in 30 s' : e.cause?.message || e.message)
      throw Object.assign(new Error(`Could not reach Bitbucket on ${method} ${full.pathname} (${code})`), { network: true, cause: e.cause })
    }
  }
  // diffs (pullrequests/<id>/diff) and logs come back as plain text
  if (res.ok) return res.status === 204 ? null : /json/i.test(res.headers.get('content-type') || 'json') ? res.json().catch(() => null) : res.text()
  const err = (await res.json().catch(() => null))?.error
  // a token missing scopes says which ones it needs: name them, so the fix is clear
  const msg = `${err?.message || res.statusText}${err?.detail?.required?.length ? ` (needs ${err.detail.required.join(', ')})` : ''}`
  const hint = res.status === 401 ? ` — the login was rejected. ${NO_AUTH}` : res.status === 403 ? ' — this login lacks permission for that' : ''
  throw Object.assign(new Error(`Bitbucket ${res.status} on ${method} ${full.pathname}: ${msg}${hint}`), { status: res.status })
}

async function api (chain, url, opts) {
  const errs = []
  for (const login of chain) {
    let auth
    try { auth = await login() } catch (e) { errs.push(e); continue }
    try { return await request(auth, url, opts) } catch (e) {
      if (e.status !== 401 && e.status !== 403) throw e
      if (login.git && e.status === 401) forgetGit() // that token is no longer valid: look it up again next time
      errs.push(e)
    }
  }
  // the last login is the Git one; say why each failed, so an API token's missing scope doesn't hide an expired Git login
  // (a network drop is said alone: the token's scope is beside the point then)
  const last = errs.at(-1)
  throw Object.assign(new Error(errs.length > 1 && !last.network ? `${last.message} · .env API token: ${errs[0].message}` : last.message), { status: last.status, network: last.network })
}

export async function slugOf (repo) {
  const url = (await exec('git', ['remote', 'get-url', repo.remote], { cwd: repo.path, env, windowsHide: true })).stdout.trim()
  const m = url.match(/bitbucket\.org[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/)
  if (!m) throw new Error(`The ${repo.remote} remote of ${repo.name} is not on bitbucket.org: ${url}`)
  return `${m[1]}/${m[2]}`
}

const enc = s => encodeURIComponent(s) // pipeline and step uuids look like {…}
let me = null // the signed-in user (uuid, display_name), once known

export async function connect (repo) {
  const chain = logins()
  const slug = await slugOf(repo)
  const get = url => api(chain, url)
  const post = (url, body) => api(chain, url, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
  const pages = async (url, max = 10) => {
    const out = []
    for (let i = 0; url && i < max; i++) {
      const page = await get(url)
      out.push(...(page.values || []))
      url = page.next
    }
    return out
  }
  // who the user is, looked up once: the .env token may lack read:user (a refused call, then Git Credential Manager), and
  // every watcher check connects again
  const user = me || (me = await get('/user'))
  const repoBase = `/repositories/${slug}`
  const base = `${repoBase}/pullrequests`
  return {
    slug,
    me: { uuid: user.uuid, name: user.display_name },
    openPullRequests: roles => {
      const q = `state="OPEN" AND (${roles.map(r => `${ROLE_FIELD[r]}="${user.uuid}"`).join(' OR ')})`
      return pages(`${base}?pagelen=50&q=${encodeURIComponent(q)}&fields=${encodeURIComponent('+values.participants')}`)
    },
    // the user's own PRs in any state, updated since sinceIso (newest first): the learner reads their reviews
    myPullRequests: (sinceIso, max = 3) => pages(`${base}?pagelen=50&state=OPEN&state=MERGED&state=DECLINED&sort=-updated_on&q=${encodeURIComponent(`author.uuid="${user.uuid}" AND updated_on > ${sinceIso}`)}`, max),
    // anyone's open or merged PRs with this text (a ticket key) in the title or the branch name, and those from one branch
    pullRequestsNaming: text => pages(`${base}?pagelen=20&sort=-updated_on&q=${encodeURIComponent(`(state="OPEN" OR state="MERGED") AND (title ~ "${text}" OR source.branch.name ~ "${text}")`)}`, 1),
    pullRequestsFrom: branch => pages(`${base}?pagelen=5&sort=-updated_on&q=${encodeURIComponent(`(state="OPEN" OR state="MERGED") AND source.branch.name = "${branch}"`)}`, 1),
    comments: n => pages(`${base}/${n}/comments?pagelen=100`),
    pullRequest: n => get(`${base}/${n}`),
    // Build statuses of the PR's commits. The Git login can read these, unlike Pipelines.
    statuses: n => pages(`${base}/${n}/statuses?pagelen=50`, 2),
    // Pipelines need an API token with pipeline scopes (see logins()). A pipeline is addressed by its
    // uuid or its build number.
    pipeline: ref => get(`${repoBase}/pipelines/${enc(ref)}`),
    steps: uuid => pages(`${repoBase}/pipelines/${enc(uuid)}/steps/?pagelen=100`, 2),
    environments: () => pages(`${repoBase}/environments/?pagelen=100`, 2),
    // What Bitbucket's own Resume button calls for a halted step. Not in the public API docs.
    startStep: (uuid, step) => post(`${repoBase}/pipelines/${enc(uuid)}/steps/${enc(step)}/start_step`),
    runPipeline: target => post(`${repoBase}/pipelines/`, { target }),
    stopPipeline: uuid => post(`${repoBase}/pipelines/${enc(uuid)}/stopPipeline`),
    // Writes, used only when the user taps Send on a Brain draft.
    addComment: (n, raw, parentId) => post(`${base}/${n}/comments`, { content: { raw }, ...(parentId ? { parent: { id: Number(parentId) } } : {}) }),
    createPullRequest: ({ title, description, source, destination, reviewers = [] }) => post(base, { title, description, source: { branch: { name: source } }, destination: { branch: { name: destination } }, close_source_branch: false, ...(reviewers.length ? { reviewers: reviewers.map(uuid => ({ uuid })) } : {}) })
  }
}

export const requestForTests = request
export const cliPath = fileURLToPath(import.meta.url).replace(/\\/g, '/')

// Each Bitbucket login on its own, for the Logins panel: the .env API token (reading PRs needs read scopes) and
// the Git login (Git Credential Manager, which expires after a few idle hours).
const FULL_TOKEN = 'create a Bitbucket API token with scopes read:user, read:repository, read:pullrequest, read:pipeline and write:pipeline at id.atlassian.com, and put it in BITBUCKET_API_TOKEN'
export async function loginHealth (slug) {
  const [api, gitLogin] = logins().length > 1 ? logins() : [null, logins()[0]]
  const why = e => e.message.replace(/^Bitbucket \d+ on GET \S+: /, '')
  const prs = async auth => {
    try {
      await request(auth, '/user')
      await request(auth, `/repositories/${slug}/pullrequests?pagelen=1`)
      return null
    } catch (e) { return e }
  }
  // no HTTP status (fetch failed, timeout) means the network dropped, not that the login is bad
  const offline = e => e?.network && { ok: null, state: `${e.message}; check again` }
  const probeGit = async () => {
    try {
      const e = await prs(await gitLogin())
      return offline(e) || (e ? { ok: false, state: why(e) } : { ok: true, state: 'works' })
    } catch (e) { return offline(e) || { ok: false, state: why(e) } }
  }
  // The API token is checked per job: pipelines (only it can resume them) and pull requests (the Git login covers those)
  const probeApi = async () => {
    if (!api) return { ok: false, state: 'not set', fix: 'Add BITBUCKET_EMAIL and BITBUCKET_API_TOKEN to .env' }
    let auth
    try { auth = await api() } catch (e) { return { ok: false, state: why(e) } }
    const [pr, pipe] = await Promise.all([prs(auth), request(auth, `/repositories/${slug}/pipelines/?pagelen=1`).then(() => null, e => e)])
    if (!pr && !pipe) return { ok: true, state: 'works for pull requests and pipelines' }
    if (offline(pr) || offline(pipe)) return offline(pr) || offline(pipe)
    if (pipe) return { ok: false, state: `cannot read pipelines: ${why(pipe)}`, fix: FULL_TOKEN }
    if (pr.status !== 403) return { ok: false, state: why(pr), fix: FULL_TOKEN }
    return { ok: 'partial', state: 'works for pipelines; pull requests use the Git login (this token has no read:user, read:repository or read:pullrequest scope)', fix: `Optional: ${FULL_TOKEN}, so pull requests keep working when the Git login expires` }
  }
  const [a, g] = await Promise.all([probeApi(), probeGit()])
  if (g.ok === false) g.fix ='Run git fetch in your web-app checkout once; if a Bitbucket sign-in window opens, sign in'
  return { apiToken: a, gitLogin: g }
}

// CLI, also used by agents (see BITBUCKET_NOTE in agent.js) so they never handle the token:
//   node server/bitbucket.js                          check the login and list your open PRs
//   node server/bitbucket.js GET <api path>           e.g. GET repositories/fams-main/web-app/pullrequests/123/comments
//   node server/bitbucket.js POST <api path> '<json>' (or - to read the JSON from stdin); also PUT, DELETE
async function cli ([method, url, body]) {
  const { config } = await import('./config.js') // also loads .env for the optional API token
  if (!method) {
    const bb = await connect(config.repos.find(r => r.name === config.prWatch.repo))
    const prs = await bb.openPullRequests(config.prWatch.roles)
    console.log(`Signed in to Bitbucket as ${bb.me.name}. ${prs.length} open PR(s) in ${bb.slug} (${config.prWatch.roles.join(' or ')}):`)
    for (const p of prs) {
      const reviews = (p.participants || []).filter(x => x.state).map(x => `${x.user.display_name} ${x.state}`).join(', ')
      console.log(`  #${p.id} ${p.title} · ${p.comment_count} comments${reviews ? ` · ${reviews}` : ''}`)
    }
    const pipes = await bb.environments().then(() => 'yes', e => e.status === 403
      ? 'no, so halted pipelines cannot be resumed. Add an Atlassian API token with pipeline scopes to .env (see README)'
      : `unknown (${e.message})`)
    console.log(`Pipelines access: ${pipes}`)
    return
  }
  const verb = method.toUpperCase()
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(verb) || !url) throw new Error('Usage: node bitbucket.js [GET|POST|PUT|DELETE <api path> [json body | -]]')
  // Git Bash on Windows rewrites a leading-slash argument such as /user into C:/Program Files/Git/user; undo that.
  url = url.replace(/^[A-Za-z]:[\\/].*?[\\/](?=(?:2\.0[\\/])?(?:repositories|workspaces|pullrequests|users?|teams|snippets)\b)/, '/')
  // A literal + in the query (Bitbucket's fields=+values.x) would arrive as a space and return {}; spaces can be typed as spaces.
  url = url.replace(/\?.*/, q => q.replace(/\+/g, '%2B'))
  if (body === '-') body = await new Promise(resolve => { let s = ''; process.stdin.on('data', d => { s += d }).on('end', () => resolve(s)) })
  if (body) JSON.parse(body)
  const out = await api(logins(), url, { method: verb, body: verb === 'GET' ? undefined : body })
  console.log(typeof out === 'string' ? out : JSON.stringify(out))
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  cli(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1) })
}
