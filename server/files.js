// Files for agents to read: a Jira ticket's attachments and files the user attaches in a chat. They are saved outside
// every repo and worktree (so nothing gets committed by mistake), in one folder that every session may read
// (agent.js passes it as additionalDirectories). Images and PDFs open with the Read tool; office files with a skill.
import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from './config.js'
import * as jira from './jira.js'

export const filesDir = path.join(dataDir, 'files')
fs.mkdirSync(filesDir, { recursive: true })

export const MAX_FILE_MB = 25
const slash = p => p.split(path.sep).join('/')

export const size = n => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`

// a name that is safe as one file name on Windows and elsewhere, keeping the extension readable
export function safeName (name) {
  const base = String(name || '').split(/[\\/]/).pop()
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(-120)
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean || 'file'
}

// spec.pdf, then spec (2).pdf, spec (3).pdf, … when the name is taken in that folder
function freePath (dir, name) {
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let n = 1; ; n++) {
    const p = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`)
    if (!fs.existsSync(p)) return p
  }
}

const chatDir = chatId => {
  if (!/^[\w-]+$/.test(chatId)) throw new Error('Bad chat id')
  return path.join(filesDir, 'chats', chatId)
}

// files the user attached to a chat message: [{ name, mediaType, data (base64) }] → [{ name, type, bytes, path }]
export function saveUploads (chatId, uploads) {
  if (!uploads?.length) return []
  const dir = chatDir(chatId)
  fs.mkdirSync(dir, { recursive: true })
  return uploads.map(u => {
    const buf = Buffer.from(u.data, 'base64')
    const p = freePath(dir, safeName(u.name))
    fs.writeFileSync(p, buf)
    return { name: path.basename(p), type: u.mediaType || 'application/octet-stream', bytes: buf.length, path: slash(p) }
  })
}

export const removeChatFiles = chatId => fs.rmSync(chatDir(chatId), { recursive: true, force: true })

// What the session reads with the user's message. The chat page shows only the file names (filesIn).
const READ_HINT = 'Read each one with the Read tool: it shows you images and PDFs. For .xlsx, .docx or .pptx use the matching skill, or a short script.'
export const filesNote = saved => saved.length
  ? `<agent-hub-files>\nThe user attached ${saved.length === 1 ? 'this file' : 'these files'}, saved on this machine. ${READ_HINT}\n${saved.map(f => `- "${f.name}" · ${f.type} · ${size(f.bytes)} · ${f.path}`).join('\n')}\n</agent-hub-files>`
  : ''
const NOTE_RE = /<agent-hub-files>([\s\S]*?)<\/agent-hub-files>/g
export const stripFilesNote = t => t.replace(NOTE_RE, '')
// the file names in a message's note, for the chat page (quoted: a saved name never holds a ")
export const filesIn = t => [...t.matchAll(NOTE_RE)].flatMap(m => [...m[1].matchAll(/^- "([^"]+)"/gm)].map(l => l[1]))

// ---------- Jira attachments ----------

// The attachment names as saved: a name used twice in one ticket gets the attachment's id, so neither overwrites the other
const savedNames = list => {
  const count = {}
  for (const a of list) count[safeName(a.filename)] = (count[safeName(a.filename)] || 0) + 1
  return list.map(a => {
    const name = safeName(a.filename)
    if (count[name] < 2) return name
    const ext = path.extname(name)
    return `${name.slice(0, name.length - ext.length)} (${a.id})${ext}`
  })
}

// Download a ticket's attachments (all, or the ones named) into one folder per ticket, read-only and as the user.
// A file already there with the same size is kept, so asking again costs nothing.
// → { dir, saved: [{ name, type, bytes, path, author, created }], skipped: [{ name, why }] }
export async function jiraAttachments (key, { names, dir } = {}) {
  if (!/^[A-Z][A-Z0-9]+-\d+$/i.test(key)) throw new Error(`"${key}" is not a Jira key such as FM-1234`)
  const all = await jira.attachments(key.toUpperCase())
  const want = names?.length ? names.map(n => n.toLowerCase()) : null
  const saveAs = savedNames(all)
  const picked = all.map((a, i) => ({ ...a, saveAs: saveAs[i] })).filter(a => !want || want.includes(a.filename.toLowerCase()) || want.includes(a.saveAs.toLowerCase()))
  const out = dir || path.join(filesDir, 'jira', key.toUpperCase())
  fs.mkdirSync(out, { recursive: true })
  const saved = []
  const skipped = want ? want.filter(n => !picked.some(a => a.filename.toLowerCase() === n || a.saveAs.toLowerCase() === n)).map(name => ({ name, why: 'no attachment with that name' })) : []
  for (const a of picked) {
    if (a.size > MAX_FILE_MB * 1024 ** 2) { skipped.push({ name: a.filename, why: `${size(a.size)}, over ${MAX_FILE_MB} MB: open it in Jira` }); continue }
    const p = path.join(out, a.saveAs)
    try {
      if (!(fs.existsSync(p) && fs.statSync(p).size === a.size)) fs.writeFileSync(p, await jira.attachmentContent(a.id))
      saved.push({ name: a.saveAs, type: a.mimeType, bytes: a.size, path: slash(p), author: a.author, created: a.created })
    } catch (e) { skipped.push({ name: a.filename, why: e.message }) }
  }
  return { dir: slash(out), saved, skipped }
}

export function attachmentsText (key, r) {
  if (!r.saved.length && !r.skipped.length) return `${key} has no attachments.`
  return [
    r.saved.length && `Saved ${r.saved.length} attachment(s) of ${key} on this machine. ${READ_HINT}`,
    ...r.saved.map(f => `- ${f.name} · ${f.type} · ${size(f.bytes)} · from ${f.author || '?'} on ${(f.created || '').slice(0, 10)} · ${f.path}`),
    ...(r.skipped.length ? ['Not saved:', ...r.skipped.map(s => `- ${s.name}: ${s.why}`)] : [])
  ].filter(Boolean).join('\n')
}

// Ticket folders untouched for this many days are removed when Agent Hub starts (chat folders go with their chat)
export function pruneJira (days = 30) {
  const root = path.join(filesDir, 'jira')
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const p = path.join(root, d)
    if (Date.now() - fs.statSync(p).mtimeMs > days * 86400e3) fs.rmSync(p, { recursive: true, force: true })
  }
}
