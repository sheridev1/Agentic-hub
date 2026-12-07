// Shared node_modules for agent worktrees. A fresh worktree has none, and npm ci there takes about 10 minutes.
// One install per package-lock.json (by content hash) lives in <worktreesDir>/_deps/<hash>/node_modules and is
// linked into each new worktree as a directory junction. It is kept apart from the user's own checkout, so it
// cannot disturb their dev server, and it is warmed up in the background for the base branch's lock file.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'

const store = path.join(config.worktreesDir, '_deps')
const installing = new Map() // hash → Promise<node_modules path>
const KEEP = 4 // installs kept besides the ones a worktree still links to

// git on Windows checks files out with CRLF but `git show` gives LF: the same lock file must get the same hash
const hashOf = text => crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16)
const done = dir => fs.existsSync(path.join(dir, '.complete'))
export const isLink = p => { try { return fs.lstatSync(p).isSymbolicLink() } catch { return false } }

function run (cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    // HUSKY=0: the project's prepare step (husky install) needs a git checkout, which this folder is not
    const child = spawn(cmd, args, { cwd, env: { ...process.env, HUSKY: '0' }, windowsHide: true, shell: process.platform === 'win32' })
    let err = ''
    child.stderr.on('data', d => { err = (err + d).slice(-4000) })
    const timer = setTimeout(() => { child.kill(); reject(new Error('npm ci took over 30 minutes')) }, 30 * 60e3)
    child.on('error', e => { clearTimeout(timer); reject(e) })
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`npm ci failed (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`)) })
  })
}

// The project's own install scripts (web-app's prepare runs husky, written for sh, which fails under Windows'
// cmd.exe) set up the checkout, not the dependencies, so the shared copy leaves them out.
const withoutOwnScripts = pkg => {
  try {
    const p = JSON.parse(pkg)
    for (const s of ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']) delete p.scripts?.[s]
    return JSON.stringify(p, null, 2)
  } catch { return pkg }
}

async function install (dir, files) {
  fs.rmSync(dir, { recursive: true, force: true }) // a half-finished earlier try
  fs.mkdirSync(dir, { recursive: true })
  files = { ...files, 'package.json': withoutOwnScripts(files['package.json']) }
  for (const [name, text] of Object.entries(files)) if (text != null) fs.writeFileSync(path.join(dir, name), text)
  const t = Date.now()
  await run('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], dir)
  fs.writeFileSync(path.join(dir, '.complete'), String(Date.now()))
  console.log(`deps: installed ${path.basename(dir)} in ${Math.round((Date.now() - t) / 1000)} s`)
  prune()
}

// The node_modules for these files, installing it once if needed. wait: false returns null while it installs.
export async function ensure ({ lock, pkg, npmrc }, { wait = true } = {}) {
  const hash = hashOf(lock)
  const dir = path.join(store, hash)
  const nm = path.join(dir, 'node_modules')
  if (done(dir)) return nm
  if (!installing.has(hash)) {
    installing.set(hash, install(dir, { 'package-lock.json': lock, 'package.json': pkg, '.npmrc': npmrc })
      .then(() => nm).finally(() => installing.delete(hash)))
  }
  return wait ? installing.get(hash) : (installing.get(hash).catch(e => console.warn('deps:', e.message)), null)
}

const read = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null

// Link the shared node_modules into a new worktree. Returns 'linked', 'present', 'installing' or 'no lock file'.
export async function link (worktree, repo, { wait = true } = {}) {
  const target = path.join(worktree, 'node_modules')
  if (fs.existsSync(target) || isLink(target)) return 'present'
  const lock = read(path.join(worktree, 'package-lock.json'))
  const pkg = read(path.join(worktree, 'package.json'))
  if (!lock || !pkg) return 'no lock file'
  const nm = await ensure({ lock, pkg, npmrc: read(path.join(worktree, '.npmrc')) }, { wait })
  if (!nm) return 'installing'
  fs.symlinkSync(nm, target, 'junction')
  // husky's hook helper (.husky/_) is made by npm's prepare step, which a linked worktree never runs;
  // without it the pre-commit hook (lint-staged) cannot start
  const helper = path.join(repo.path, '.husky', '_')
  const mine = path.join(worktree, '.husky', '_')
  if (fs.existsSync(helper) && fs.existsSync(path.dirname(mine)) && !fs.existsSync(mine)) fs.cpSync(helper, mine, { recursive: true })
  return 'linked'
}

// Before a worktree is deleted: remove the link itself, so nothing ever deletes through it into the shared copy.
export function unlink (worktree) {
  const target = path.join(worktree, 'node_modules')
  if (isLink(target)) fs.unlinkSync(target)
}

// Install the base branch's dependencies ahead of time, so the next builder starts at once.
// ref: the base branch by default, or another remote ref (an open PR's branch, whose lock file can differ from develop's)
export async function prewarm (repo, gitShow, ref = `${repo.remote}/${repo.baseBranch}`) {
  const [lock, pkg, npmrc] = await Promise.all(['package-lock.json', 'package.json', '.npmrc'].map(f => gitShow(repo.path, `${ref}:${f}`).catch(() => null)))
  if (!lock || !pkg) return 'no lock file'
  await ensure({ lock, pkg, npmrc })
  return 'ready'
}

// Keep the installs that a worktree still links to, plus the newest few.
function prune () {
  try {
    const used = new Set()
    for (const d of fs.readdirSync(config.worktreesDir)) {
      const nm = path.join(config.worktreesDir, d, 'node_modules')
      if (isLink(nm)) try { used.add(path.basename(path.dirname(fs.realpathSync(nm)))) } catch {}
    }
    const all = fs.readdirSync(store).map(h => ({ h, at: Number(read(path.join(store, h, '.complete')) || 0) }))
      .filter(x => x.at).sort((a, b) => b.at - a.at)
    for (const { h } of all.slice(KEEP)) if (!used.has(h) && !installing.has(h)) fs.rmSync(path.join(store, h), { recursive: true, force: true })
  } catch (e) { console.warn('deps: prune:', e.message) }
}

export const status = () => {
  try { return { ready: fs.readdirSync(store).filter(h => done(path.join(store, h))).length, installing: installing.size } } catch { return { ready: 0, installing: installing.size } }
}
