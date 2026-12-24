import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { config } from './config.js'
import { unlink as unlinkDeps } from './deps.js'

const exec = promisify(execFile)
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env, maxBuffer: 50e6, windowsHide: true, timeout: 120e3 })).stdout

export async function createWorktree (repo, chatId) {
  const short = chatId.slice(0, 8)
  const dir = path.join(config.worktreesDir, `${repo.name}-${short}`)
  const base = `${repo.remote}/${repo.baseBranch}`
  await git(repo.path, 'fetch', repo.remote, repo.baseBranch).catch(e => console.warn(`fetch ${base} failed, using local ref:`, e.message))
  await git(repo.path, 'worktree', 'add', '-b', `agent/${short}`, dir, base)
  return dir
}

// A worktree on an existing remote branch (e.g. a PR's source branch), on a local branch of its own so
// it never clashes with a checkout of the same branch elsewhere. Push back with pushBranch().
export async function createWorktreeOnBranch (repo, chatId, branch) {
  const short = chatId.slice(0, 8)
  const dir = path.join(config.worktreesDir, `${repo.name}-${short}`)
  await git(repo.path, 'fetch', repo.remote, branch)
  await git(repo.path, 'worktree', 'add', '-b', `agent/${short}`, dir, `${repo.remote}/${branch}`)
  return dir
}

// One shared read-only checkout of the base branch, for the answer agent (tasks.js asks): made once, then moved to the
// base branch's latest commit before each question. Detached, so it holds no branch; nothing is ever written in it.
export async function readerWorktree (repo) {
  const dir = path.join(config.worktreesDir, `${repo.name}-develop-reader`)
  const base = `${repo.remote}/${repo.baseBranch}`
  await git(repo.path, 'fetch', repo.remote, repo.baseBranch).catch(e => console.warn(`fetch ${base} failed, using local ref:`, e.message))
  if (!fs.existsSync(path.join(dir, '.git'))) await git(repo.path, 'worktree', 'add', '--detach', dir, base)
  else await git(dir, 'checkout', '--detach', '--force', base)
  return { dir, sha: (await git(dir, 'rev-parse', '--short', 'HEAD')).trim() }
}

// A chat's worktree that was removed (a clean-up, or after its PR closed), made again at the same path on the chat's own
// local branch, so its session resumes there with everything that branch had.
export const hasBranch = (repo, branch) => git(repo.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false)
export async function restoreWorktree (repo, dir, branch) {
  await git(repo.path, 'worktree', 'prune').catch(() => {})
  await git(repo.path, 'worktree', 'add', dir, branch)
}

// Never forces: a branch that moved on the remote is reported, not overwritten.
export async function pushBranch (cwd, remote, branch) {
  return (await exec('git', ['push', remote, `HEAD:refs/heads/${branch}`], { cwd, env, windowsHide: true, timeout: 120e3 })).stderr.trim()
}

// The user's own changes in their checkout (or one of the repo's worktrees), committed and pushed when they tap
// "Commit & push" on a Brain draft. Only the listed files, only on the branch checked out there, never the base
// branch, never forced; the repo's hooks run (husky). Returns { sha, pushed }.
export async function changedFiles (cwd) {
  const out = await git(cwd, 'status', '--porcelain', '-uall')
  return out.split('\n').filter(Boolean).map(l => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop())
}
export async function checkCommitTarget (repo, { path: dir, branch, files }) {
  const all = await worktrees(repo)
  // real paths: git lists a worktree under its real path, which differs behind a symlink (macOS: /var is /private/var)
  const norm = p => { try { return fs.realpathSync.native(p).toLowerCase() } catch { return path.resolve(p).toLowerCase() } }
  const wt = all.find(w => norm(w.path) === norm(dir || repo.path))
  if (!wt) throw new Error(`${dir} is not ${repo.name}'s checkout or one of its worktrees`)
  if (!branch || wt.branch !== branch) throw new Error(`${wt.path} is on ${wt.branch || 'a detached HEAD'}, not ${branch}`)
  if ([repo.baseBranch, 'main', 'master', 'develop'].includes(branch)) throw new Error(`Refusing to commit straight to ${branch}`)
  const changed = new Set(await changedFiles(wt.path))
  const missing = (files || []).filter(f => !changed.has(f.replace(/\\/g, '/')))
  if (!files?.length) throw new Error('List the files to commit')
  if (missing.length) throw new Error(`Not changed in ${wt.path}: ${missing.join(', ')}`)
  return wt.path
}
// The commit an earlier try already made: git commit can make it and still fail or time out afterwards, and trying to
// commit again then finds nothing to commit. Only when HEAD is not on the base branch, has exactly this message, holds
// every one of these files, and none of them has changes left. Returns its short sha, or null.
async function alreadyCommitted (repo, cwd, files, message) {
  if (!files?.length || !message) return null
  if ((await git(cwd, 'log', '-1', '--format=%B')).trim() !== message.trim()) return null
  if (await git(cwd, 'merge-base', '--is-ancestor', 'HEAD', `${repo.remote}/${repo.baseBranch}`).then(() => true, () => false)) return null
  const held = new Set((await git(cwd, 'show', '--name-only', '--format=', '-z', 'HEAD')).split('\0').map(f => f.trim()))
  if (!files.every(f => held.has(f.replace(/\\/g, '/')))) return null
  if ((await git(cwd, 'status', '--porcelain', '--', ...files)).trim()) return null
  return (await git(cwd, 'rev-parse', '--short', 'HEAD')).trim()
}
// remoteBranch: the branch to push to when it differs from the one checked out (a task worktree is on a local
// agent/<id> branch and pushes to the PR's branch or the ticket's new one).
export async function commitAndPush (repo, { path: dir, branch, remoteBranch = branch, files, message, committed }) {
  if ([repo.baseBranch, 'main', 'master', 'develop'].includes(remoteBranch)) throw new Error(`Refusing to push straight to ${remoteBranch}`)
  const onlyPush = e => { if (/List the files/.test(e.message)) return path.resolve(dir || repo.path); throw e }
  if (!committed && files?.length) committed = await alreadyCommitted(repo, await checkCommitTarget(repo, { path: dir, branch, files: [] }).catch(onlyPush), files, message)
  const cwd = await checkCommitTarget(repo, { path: dir, branch, files: committed ? [] : files }).catch(e => {
    if (committed && /List the files/.test(e.message)) return dir || repo.path // a retry after a failed push: only push
    throw e
  })
  let sha = committed
  if (!sha) {
    // a plain commit of the index, which is what the pre-commit hook (lint-staged) expects, so nothing else may be
    // staged (checked before staging anything, so a refusal leaves the checkout as it was)
    // a merge left open (develop merged in, its conflicts resolved by a builder) is finished as the merge commit: what
    // the merge staged from develop goes in with it, so only then may other files be staged
    const inMerge = await merging(cwd)
    const want = new Set(files.map(f => f.replace(/\\/g, '/')))
    const other = inMerge ? [] : (await git(cwd, 'diff', '--cached', '--name-only')).split('\n').filter(f => f && !want.has(f))
    if (other.length) throw new Error(`Other files are staged in ${cwd}: ${other.join(', ')}. Unstage them, or list them too.`)
    if (inMerge) {
      const marked = files.filter(f => { try { return CONFLICT_MARK.test(fs.readFileSync(path.join(cwd, f), 'utf8')) } catch { return false } })
      if (marked.length) throw new Error(`Conflict markers are still in ${marked.join(', ')}`)
    }
    // a deleted file can't be named to git add (gone from disk, and from the index once its deletion is staged):
    // stage its removal with git rm --cached instead, which is a no-op when that is already staged
    const there = files.filter(f => fs.existsSync(path.join(cwd, f)))
    const gone = files.filter(f => !there.includes(f))
    if (there.length) await exec('git', ['add', '--', ...there], { cwd, env, windowsHide: true, timeout: 120e3 })
    if (gone.length) await exec('git', ['rm', '--cached', '--ignore-unmatch', '-q', '--', ...gone], { cwd, env, windowsHide: true, timeout: 120e3 })
    if (inMerge) {
      const left = await unmerged(cwd)
      if (left.length) throw new Error(`The merge still has conflicts in ${left.join(', ')}: resolve them and list them too`)
    }
    // the hooks (lint-staged, commit-msg format) can take minutes on a busy laptop. A merge of develop skips them: they
    // would lint every file develop brought in, and develop's own lint errors would block the merge commit
    // no automatic clean-up (gc) after it: git runs it before git commit returns when it cannot detach, which adds to the wait
    const failed = await exec('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', ...(inMerge ? ['--no-verify'] : []), '-m', message], { cwd, env, windowsHide: true, timeout: 600e3, maxBuffer: 50e6 }).then(() => null, e => e)
    if (failed && !await alreadyCommitted(repo, cwd, files, message).catch(() => null)) {
      const e = failed
      throw new Error(`git commit failed: ${e.killed ? 'it took more than 10 minutes. ' : ''}${(e.stderr || e.stdout || e.message).trim().split('\n').slice(-6).join(' ')}`)
    }
    sha = (await git(cwd, 'rev-parse', '--short', 'HEAD')).trim()
  }
  // the branch moved on the remote (e.g. develop was merged into it): bring those commits in first, as a merge, the way
  // "git pull" would; a conflict undoes the merge and leaves it to the user. A branch that is not on the remote yet
  // (a new ticket branch) has nothing to bring in.
  const exists = remoteBranch === branch || await remoteHas(cwd, repo.remote, remoteBranch).catch(e => {
    throw Object.assign(new Error(`Committed ${sha}, but could not reach ${repo.remote} to check ${remoteBranch}, so nothing was pushed: ${e.message}`), { committed: sha })
  })
  const merged = exists ? await mergeRemote(cwd, repo.remote, remoteBranch).catch(async e => {
    const theirs = remoteBranch !== branch && /conflict with yours/.test(e.message) ? await pushedElsewhere(cwd, repo.remote, remoteBranch).catch(() => []) : []
    throw Object.assign(new Error(theirs.length
      ? `Nothing was published. Work for this ticket was already pushed to ${remoteBranch}: ${theirs.join('; ')}. It changes the same lines, so it may be the same fix. Your version is saved here as ${sha}. If the pushed work is enough, press Complete. If not, type in this chat: compare my change with the pushed one and combine them.`
      : `Committed ${sha} on ${branch}, but ${e.message}`), { committed: sha })
  }) : 0
  try {
    await exec('git', ['push', repo.remote, `HEAD:refs/heads/${remoteBranch}`], { cwd, env, windowsHide: true, timeout: 180e3 })
  } catch (e) {
    throw Object.assign(new Error(`Committed ${sha} on ${branch}, but the push to ${remoteBranch} failed: ${(e.stderr || e.message).trim().split('\n').slice(-2).join(' ')}`), { committed: sha })
  }
  return { sha, pushed: true, merged, created: !exists }
}

// Is this branch on the remote? (asks the remote, so a branch someone just pushed counts)
export async function remoteHas (cwd, remote, branch) {
  return (await git(cwd, 'ls-remote', '--heads', remote, `refs/heads/${branch}`)).trim() !== ''
}
export const currentBranch = async cwd => (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()

// These files committed after `since` with nothing of them left uncommitted: the commit that did it ({ sha, at,
// message }), or null. Lets a task notice a commit made outside Agent Hub (by hand, or by Claude on the user's ask).
export async function committedSince (cwd, files, since) {
  if (!files?.length) return null
  if ((await git(cwd, 'status', '--porcelain', '--', ...files)).trim()) return null
  const [sha, at, message] = (await git(cwd, 'log', '-1', '--format=%h%x09%ct%x09%s', '--', ...files)).trim().split('\t')
  return sha && Number(at) * 1000 >= since ? { sha, at: Number(at) * 1000, message } : null
}

// Before a task builder starts again on a PR branch: bring in what was pushed there since (the user, a reviewer's
// suggestion, a merge of develop). Only a fast-forward, and only when nothing is uncommitted, so it can never conflict.
// Commits on a remote branch that this worktree does not have, newest first: ['8684e1978 "fix: …" by Ann, 23 Dec']. For a
// task whose own branch is new, that is work on the same ticket pushed from somewhere else meanwhile.
export async function pushedElsewhere (cwd, remote, branch) {
  if (!await remoteHas(cwd, remote, branch)) return []
  if (!await behindRemote(cwd, remote, branch)) return []
  const out = await git(cwd, 'log', '-5', '--no-merges', '--date=format:%d %b', '--format=%h "%s" by %an, %ad', `HEAD..${remote}/${branch}`)
  return out.trim().split('\n').filter(Boolean)
}

export async function catchUp (cwd, remote, branch) {
  const behind = await behindRemote(cwd, remote, branch)
  if (!behind) return { behind: 0, merged: false }
  if (await isDirty(cwd)) return { behind, merged: false, dirty: true }
  const ok = await git(cwd, 'merge', '--ff-only', `${remote}/${branch}`).then(() => true, () => false)
  return { behind, merged: ok }
}

// The worktree as it is now, uncommitted and new files included, as a git tree id. Built in a throwaway index, so the
// real index, the branch and the files are not touched.
export async function snapshotTree (cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-index-'))
  try {
    const real = path.resolve(cwd, (await git(cwd, 'rev-parse', '--git-path', 'index')).trim())
    const index = path.join(dir, 'index')
    if (fs.existsSync(real)) fs.copyFileSync(real, index)
    const opts = { cwd, env: { ...env, GIT_INDEX_FILE: index }, maxBuffer: 50e6, windowsHide: true, timeout: 60e3 }
    // no pathspec: naming node_modules, even to leave it out, makes git refuse when it is ignored (it is, in every worktree)
    await exec('git', ['add', '-A'], opts)
    return (await exec('git', ['write-tree'], opts)).stdout.trim()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
// What changed between two snapshots: [{ file, lines }], lines added plus removed (a binary file counts as very big)
export async function treeDelta (cwd, from, to) {
  const out = await git(cwd, '-c', 'core.quotepath=off', 'diff', '--no-renames', '--numstat', from, to)
  return out.split('\n').filter(Boolean).map(l => {
    const [a, r, ...f] = l.split('\t')
    return { file: f.join('\t'), lines: a === '-' ? 1e6 : Number(a) + Number(r) }
  })
}

// Lines added and removed in the uncommitted changes to these files (new files count in full)
export async function changeSize (cwd, files) {
  if (!files?.length) return { added: 0, removed: 0 }
  const out = await git(cwd, 'diff', 'HEAD', '--numstat', '--', ...files).catch(() => '')
  let added = 0
  let removed = 0
  for (const l of out.split('\n')) {
    const [a, r] = l.split('\t')
    added += Number(a) || 0
    removed += Number(r) || 0
  }
  const untracked = (await git(cwd, 'ls-files', '--others', '--exclude-standard', '--', ...files).catch(() => '')).split('\n').filter(Boolean)
  for (const f of untracked) {
    try { added += fs.readFileSync(path.join(cwd, f), 'utf8').split('\n').length } catch {}
  }
  return { added, removed }
}

// How many commits the remote branch has that this checkout doesn't (fetches it first).
export async function behindRemote (cwd, remote, branch) {
  await exec('git', ['fetch', '-q', remote, branch], { cwd, env, windowsHide: true, timeout: 120e3 })
  return Number((await git(cwd, 'rev-list', '--count', `HEAD..${remote}/${branch}`)).trim()) || 0
}
// A merge in progress in this checkout (MERGE_HEAD), and the files it still has conflicts in
// While a merge is open the status lists every file the other side brought in: only those that differ from both sides
// (conflicts resolved here, and own changes) are this worktree's work.
export async function ownChanges (cwd) {
  const files = await changedFiles(cwd)
  if (!await merging(cwd)) return files
  const theirs = new Set((await git(cwd, 'diff', '--name-only', 'MERGE_HEAD')).split('\n').map(f => f.trim()).filter(Boolean))
  const added = new Set((await git(cwd, 'ls-files', '--others', '--exclude-standard')).split('\n').map(f => f.trim()).filter(Boolean))
  return files.filter(f => theirs.has(f) || added.has(f))
}
export const merging = cwd => git(cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').then(() => true, () => false)
export const unmerged = async cwd => (await git(cwd, 'diff', '--name-only', '--diff-filter=U').catch(() => '')).split('\n').filter(Boolean)
const CONFLICT_MARK = /^(<{7}|>{7}) /m

// Merge the base branch (develop) into a task's branch, in its worktree, the way the team does by hand. Up to date:
// nothing ({ behind: 0 }). No conflicts: a merge commit with this message, not pushed ({ behind, sha }). Conflicts: the
// merge stays open with them listed ({ behind, conflicts }), for a builder to resolve; Commit & push then finishes it.
// Anything else (local changes the merge would overwrite) undoes the merge and throws.
export async function mergeBase (cwd, remote, base, message) {
  if (await merging(cwd)) throw new Error('a merge is already in progress in this worktree')
  await exec('git', ['fetch', '-q', remote, base], { cwd, env, windowsHide: true, timeout: 120e3 })
  const behind = Number((await git(cwd, 'rev-list', '--count', `HEAD..${remote}/${base}`)).trim()) || 0
  if (!behind) return { behind: 0 }
  try {
    await exec('git', ['merge', '--no-ff', '-m', message, `${remote}/${base}`], { cwd, env: { ...env, GIT_MERGE_AUTOEDIT: 'no' }, windowsHide: true, timeout: 600e3, maxBuffer: 50e6 })
    return { behind, sha: (await git(cwd, 'rev-parse', '--short', 'HEAD')).trim() }
  } catch (e) {
    const conflicts = await unmerged(cwd)
    if (conflicts.length) return { behind, conflicts }
    await exec('git', ['merge', '--abort'], { cwd, env, windowsHide: true }).catch(() => {})
    throw new Error(`merging ${remote}/${base} failed: ${(e.stderr || e.stdout || e.message).trim().split('\n').slice(-3).join(' ')}`)
  }
}

async function mergeRemote (cwd, remote, branch) {
  const behind = await behindRemote(cwd, remote, branch).catch(e => {
    throw new Error(`could not reach ${remote} to check ${branch} for new commits, so nothing was pushed: ${(e.stderr || e.message).trim().split('\n').slice(-1)[0]}`)
  })
  if (!behind) return 0
  try {
    await exec('git', ['merge', '--no-edit', `${remote}/${branch}`], { cwd, env: { ...env, GIT_MERGE_AUTOEDIT: 'no' }, windowsHide: true, timeout: 600e3, maxBuffer: 50e6 })
    return behind
  } catch (e) {
    const conflicts = (await git(cwd, 'diff', '--name-only', '--diff-filter=U').catch(() => '')).split('\n').filter(Boolean)
    await exec('git', ['merge', '--abort'], { cwd, env, windowsHide: true }).catch(() => {})
    throw new Error(conflicts.length
      ? `${remote}/${branch} has ${behind} new commit${behind === 1 ? '' : 's'} that conflict with yours in ${conflicts.join(', ')}. The merge was undone; merge and push yourself.`
      : `bringing in ${behind} new commit${behind === 1 ? '' : 's'} from ${remote}/${branch} failed: ${(e.stderr || e.message).trim().split('\n').slice(-2).join(' ')}`)
  }
}

export async function worktrees (repo) {
  const out = await git(repo.path, 'worktree', 'list', '--porcelain')
  return out.trim().split(/\n\n+/).map(b => ({
    path: b.match(/^worktree (.+)$/m)?.[1],
    branch: b.match(/^branch refs\/heads\/(.+)$/m)?.[1] || '',
    detached: /^detached$/m.test(b)
  })).filter(w => w.path)
}

// What is left in a worktree: uncommitted files and commits its upstream (or the base branch) doesn't have.
export async function leftovers (cwd, repo) {
  const lines = (await git(cwd, 'status', '--porcelain')).split('\n').filter(Boolean)
  const upstream = await git(cwd, 'rev-parse', '--abbrev-ref', '@{upstream}').then(s => s.trim(), () => `${repo.remote}/${repo.baseBranch}`)
  const ahead = await git(cwd, 'log', '--oneline', '--no-color', `${upstream}..HEAD`).then(s => s.trim().split('\n').filter(Boolean), () => [])
  const lastCommit = await git(cwd, 'log', '-1', '--format=%ct').then(s => Number(s.trim()) * 1000, () => 0)
  const deleted = lines.filter(l => l.slice(0, 2).includes('D')).length
  const created = lines.filter(l => l.startsWith('??')).length
  return { uncommitted: lines.length, changed: lines.length - deleted - created, created, deleted, unpushed: ahead, upstream, lastCommit }
}

// Is everything this worktree has already on the given ref (e.g. origin/develop)?
export const isMergedInto = (cwd, ref) => git(cwd, 'merge-base', '--is-ancestor', 'HEAD', ref).then(() => true, () => false)
export const prune = repo => git(repo.path, 'worktree', 'prune')

export async function isDirty (cwd) {
  return (await git(cwd, 'status', '--porcelain')).trim() !== ''
}

export async function removeWorktree (repo, dir, force) {
  unlinkDeps(dir) // the shared node_modules link goes first, so deleting the folder never reaches the shared copy
  await git(repo.path, 'worktree', 'remove', ...(force ? ['--force'] : []), dir)
}

// Work that already exists for a ticket: remote branches named after it with commits the base branch doesn't
// have, commits for it on branches with another name (elsewhere: a ticket built in another ticket's PR), and commits on
// the base branch that mention it. Used before a builder is proposed for new ticket work, or starts on it.
export async function ticketWork (repo, key) {
  const k = key.toLowerCase()
  const base = `${repo.remote}/${repo.baseBranch}`
  const lines = s => s.trim().split('\n').filter(Boolean)
  const refs = lines(await git(repo.path, 'for-each-ref', '--format=%(refname:short)', `refs/remotes/${repo.remote}`))
    .filter(r => r.toLowerCase().includes(k) && r !== base)
  const branches = []
  for (const ref of refs.slice(0, 5)) {
    const commits = lines(await git(repo.path, 'log', '--no-merges', '--format=%h %an: %s', `${base}..${ref}`).catch(() => ''))
    if (commits.length) branches.push({ branch: ref.replace(`${repo.remote}/`, ''), count: commits.length, commits: commits.slice(0, 3) })
  }
  const merged = lines(await git(repo.path, 'log', '-i', '-E', `--grep=${key}([^0-9]|$)`, '--format=%h %an: %s', '-n', '3', base).catch(() => ''))
  const own = new Set(refs)
  const names = new RegExp(`(^|[^a-z0-9])${key}([^0-9]|$)`, 'i')
  const found = lines(await git(repo.path, 'log', `--remotes=${repo.remote}`, '--not', base, '--no-merges', '-i', '-E', `--grep=${key}([^0-9]|$)`, '--format=%H %h %an: %s', '-n', '30').catch(() => ''))
    .map(l => ({ sha: l.slice(0, l.indexOf(' ')), line: l.slice(l.indexOf(' ') + 1) })).filter(c => names.test(c.line))
  const at = new Map()
  for (const c of found) {
    const on = lines(await git(repo.path, 'for-each-ref', '--contains', c.sha, '--format=%(refname:short)', `refs/remotes/${repo.remote}`).catch(() => ''))
    if (on.some(r => own.has(r))) continue // on the ticket's own branch, and on any branch stacked on it
    for (const r of on.slice(0, 5)) at.set(r, [...(at.get(r) || []), c.line])
  }
  const elsewhere = [...at].sort((a, b) => b[1].length - a[1].length).slice(0, 3).map(([r, commits]) => ({ branch: r.replace(`${repo.remote}/`, ''), count: commits.length, commits: commits.slice(0, 3) }))
  return { branches, elsewhere, merged }
}
export const fetchRemote = repo => git(repo.path, 'fetch', repo.remote, '--prune')

// a file as it is on a ref, e.g. show(repo.path, 'origin/develop:package-lock.json')
export const show = (cwd, spec) => git(cwd, 'show', spec)

export async function diff (cwd, repo) {
  const base = `${repo.remote}/${repo.baseBranch}`
  const [branch, status, patch, commits] = await Promise.all([
    git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'),
    git(cwd, 'status', '--porcelain'),
    git(cwd, 'diff', 'HEAD', '--no-color'),
    git(cwd, 'log', '--oneline', '--no-color', `${base}..HEAD`).catch(() => '')
  ])
  const max = 400_000
  return {
    branch: branch.trim(),
    base,
    status: status.trimEnd(),
    commits: commits.trimEnd(),
    patch: patch.length > max ? patch.slice(0, max) + '\n… diff truncated …' : patch
  }
}
