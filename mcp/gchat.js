import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const dir = path.join(os.homedir(), '.gchat-mcp')
const clientFile = path.join(dir, 'client_secret.json')
const tokenFile = path.join(dir, 'token.json')
const SCOPES = [
  'https://www.googleapis.com/auth/chat.spaces.create',
  'https://www.googleapis.com/auth/chat.messages.create',
  'https://www.googleapis.com/auth/directory.readonly',
  // read: lets Agent Hub's Google reader see DMs and @mentions to you, and today's meetings
  'https://www.googleapis.com/auth/chat.spaces.readonly',
  'https://www.googleapis.com/auth/chat.messages.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly'
]
const b64url = buf => buf.toString('base64url')
const request = (url, init) => fetch(url, init).catch(e => { throw new Error(`Could not reach ${new URL(url).host}: ${e.cause?.code || e.cause?.message || e.message}`) })

function oauthClient () {
  try {
    const json = JSON.parse(fs.readFileSync(clientFile, 'utf8'))
    return json.installed || json.web
  } catch {
    throw new Error(`Missing ${clientFile}: download the Desktop OAuth client JSON from Google Cloud and save it there`)
  }
}

async function tokenRequest (params) {
  const res = await request('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams(params) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Google sign-in error: ${json.error_description || json.error || res.status}`)
  return json
}

let cached = { token: '', expires: 0, scopes: [], signedIn: 0 }
export async function accessToken () {
  // a new sign-in (node mcp/gchat.js auth) rewrites the token file: drop the cached token so new permissions apply at once
  const signedIn = (() => { try { return fs.statSync(tokenFile).mtimeMs } catch { return 0 } })()
  if (cached.expires > Date.now() + 60e3 && cached.signedIn === signedIn) return cached.token
  let refreshToken
  try { refreshToken = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refresh_token } catch {}
  if (!refreshToken) throw new Error(`Not signed in to Google: run "node ${fileURLToPath(import.meta.url)} auth"`)
  const { client_id, client_secret } = oauthClient()
  const t = await tokenRequest({ client_id, client_secret, refresh_token: refreshToken, grant_type: 'refresh_token' })
  cached = { token: t.access_token, expires: Date.now() + t.expires_in * 1000, scopes: String(t.scope || '').split(' '), signedIn }
  return cached.token
}

// The scopes this sign-in was granted (an older sign-in may lack the read scopes above).
export async function grantedScopes () {
  await accessToken()
  return cached.scopes
}

export async function google (url, body) {
  const res = await request(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Google API ${res.status}: ${json.error?.message || res.statusText}`)
  return json
}

async function auth () {
  const { client_id, client_secret } = oauthClient()
  const verifier = b64url(randomBytes(32))
  const state = b64url(randomBytes(16))
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const redirect_uri = `http://127.0.0.1:${server.address().port}`
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state
  })
  console.log(`Sign in to Google in your browser. If it does not open, visit:\n${url}\n`)
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]]
  execFile(cmd, args, () => {})
  const code = await new Promise((resolve, reject) => server.on('request', (req, res) => {
    const q = new URL(req.url, redirect_uri).searchParams
    if (!q.get('code') && !q.get('error')) return res.end()
    res.end(q.get('code') ? 'Signed in. You can close this tab.' : 'Sign-in failed. You can close this tab.')
    server.close()
    if (q.get('state') !== state) reject(new Error('Sign-in state mismatch, try again'))
    else if (q.get('error')) reject(new Error(`Sign-in refused: ${q.get('error')}`))
    else resolve(q.get('code'))
  }))
  const t = await tokenRequest({ code, client_id, client_secret, redirect_uri, grant_type: 'authorization_code', code_verifier: verifier })
  if (!t.refresh_token) throw new Error('Google returned no refresh token: remove the app under myaccount.google.com/permissions and run auth again')
  fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: t.refresh_token }), { mode: 0o600 })
  console.log(`Signed in. Token saved to ${tokenFile}`)
}

export async function sendDirectMessage (email, text) {
  const space = await google('https://chat.googleapis.com/v1/spaces:setup', {
    space: { spaceType: 'DIRECT_MESSAGE' },
    memberships: [{ member: { name: `users/${email}`, type: 'HUMAN' } }]
  })
  await google(`https://chat.googleapis.com/v1/${space.name}/messages`, { text })
  return `Sent to ${email} in Google Chat`
}

// Post into a space (e.g. the standup room) as the signed-in user. space: "spaces/AAAA…"
export async function sendToSpace (space, text) {
  await google(`https://chat.googleapis.com/v1/${space}/messages`, { text })
  return `Posted to ${space} in Google Chat`
}

// Reply to a message as the signed-in user: in its thread in a space, straight into a DM (a thread there reads oddly)
export async function replyTo (space, thread, text) {
  const inThread = !!thread
  await google(`https://chat.googleapis.com/v1/${space}/messages${inThread ? '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' : ''}`, inThread ? { text, thread: { name: thread } } : { text })
  return 'Sent in Google Chat'
}

// The messages around one: its thread in a space, or the last messages of a DM; oldest first, one line each
// What a message says, whatever it is made of. A Meet link, a call, a forwarded message, a file or a card comes with an
// empty text: the content sits in other fields, and reading only the text lost it. '' when there is really nothing.
const LINKS = { CALENDAR_EVENT: 'a calendar invite', DRIVE_FILE: 'a Drive file', CHAT_SPACE: 'a link to a Chat conversation' }
export function messageSays (m) {
  const said = (m.text || m.formattedText || '').trim()
  const out = said ? [said] : []
  const q = m.quotedMessageMetadata
  const quoted = (q?.quotedMessageSnapshot?.text || q?.quotedMessageSnapshot?.formattedText || '').trim()
  if (quoted) out.push(q.quoteType === 'FORWARD' ? `(forwarded a message from ${q.quotedMessageSnapshot.sender || q.forwardedMetadata?.spaceDisplayName || 'another chat'}) "${quoted}"` : `(in reply to ${q.quotedMessageSnapshot.sender || 'an earlier message'}: "${quoted.slice(0, 300)}")`)
  for (const a of m.annotations || []) {
    const r = a.richLinkMetadata
    if (!r?.uri || said.includes(r.uri)) continue
    const meet = r.meetSpaceLinkData
    const what = meet?.type === 'HUDDLE' ? `called in Chat${meet.huddleStatus === 'MISSED' ? ', missed' : meet.huddleStatus === 'ENDED' ? ', the call has ended' : ''}` : r.richLinkType === 'MEET_SPACE' ? 'sent a Google Meet meeting link' : `sent ${LINKS[r.richLinkType] || 'a link'}`
    out.push(`(${what}) ${r.uri}`)
  }
  const files = (m.attachment || []).map(a => a.contentName).filter(Boolean)
  if (m.attachment?.length) out.push(`(sent ${files.length ? files.join(', ') : 'an attachment'})`)
  if (m.attachedGifs?.length) out.push('(sent a GIF)')
  const card = m.cardsV2?.[0]?.card?.header
  if (m.cardsV2?.length) out.push(`(sent a card${card?.title ? `: ${[card.title, card.subtitle].filter(Boolean).join(', ')}` : ''})`)
  return out.join('\n')
}

export async function threadText (space, thread, limit = 30) {
  const q = new URLSearchParams({ pageSize: String(limit), orderBy: 'createTime desc' })
  const list = filter => google(`https://chat.googleapis.com/v1/${space}/messages?${new URLSearchParams({ ...Object.fromEntries(q), ...(filter ? { filter } : {}) })}`)
  const res = thread ? await list(`thread.name = ${thread}`).catch(() => list('')) : await list('')
  return (res.messages || []).reverse().map(m => `${m.sender?.displayName || m.sender?.name || 'someone'} · ${String(m.createTime || '').slice(0, 16).replace('T', ' ')}: ${messageSays(m) || '(no text)'}`).join('\n')
}

function serve () {
  const server = new McpServer({ name: 'gchat', version: '1.0.0' })
  const run = fn => async args => {
    try {
      return { content: [{ type: 'text', text: await fn(args) }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true }
    }
  }

  server.registerTool('find_person', {
    description: 'Look up a colleague in the company Google directory by name (or part of a name or email). Returns "Name <email>" lines. Use it to get the email before send_direct_message. If more than one person matches, ask the user which one; never guess.',
    inputSchema: { query: z.string().min(2).max(100) }
  }, run(async ({ query }) => {
    const json = await google('https://people.googleapis.com/v1/people:searchDirectoryPeople?' + new URLSearchParams({
      query, readMask: 'names,emailAddresses', sources: 'DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE', pageSize: '10'
    }))
    const people = (json.people || []).map(p => `${p.names?.[0]?.displayName || '?'} <${p.emailAddresses?.[0]?.value}>`).filter(p => !p.endsWith('<undefined>'))
    return people.length ? people.join('\n') : `No one in the directory matches "${query}"`
  }))

  server.registerTool('send_direct_message', {
    description: 'Send a Google Chat direct message to a colleague as the signed-in user (opens the DM if there is none). Plain text; bare links are clickable.',
    inputSchema: { email: z.string().email(), text: z.string().min(1).max(4000) }
  }, run(({ email, text }) => sendDirectMessage(email, text)))

  return server.connect(new StdioServerTransport())
}

// Agent Hub imports this file for sendDirectMessage and the Google reader; only run it when started directly.
if (path.resolve(process.argv[1] || '') !== fileURLToPath(import.meta.url)) {
  // imported
} else if (process.argv[2] === 'auth') {
  fs.mkdirSync(dir, { recursive: true })
  auth().then(() => process.exit(0), e => { console.error(e.message); process.exit(1) })
} else {
  serve()
}
