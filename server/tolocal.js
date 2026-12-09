// Bring a task's changes into the user's own checkout, where their dev servers (:3000 and :5173) run: the task's
// branch at the worktree's commit, then the worktree's uncommitted changes on top, as the builder used to do by hand
// (git checkout, git apply). Worktrees share the repository, so commits not pushed yet are there too.
// Never loses the user's work: a checkout with uncommitted changes is refused unless stash is asked for.
// Used by scripts/to-local.mjs and by "bring changes to local" in a task's chat (tasks.js).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env, maxBuffer: 100e6, windowsHide: true, timeout: 120e3 })).stdout
const ok = p => p.then(() => true, () => false)
const lines = s => s.split('\n').map(x => x.trim()).filter(Boolean)
const fail = message => { throw Object.assign(new Error(message), { status: 409 }) }

// worktree: the task's folder · branch: the branch name to use in the checkout (the task's remote branch) · files:
// only these (the builder's report), else everything changed there · main: the user's checkout · stash: put the
// user's uncommitted changes aside first · dryRun: check and say what would happen, change nothing
export async function toLocal ({ worktree, branch, files, main, remote = 'origin', stash = false, dryRun = false }) {
  if (!worktree || !fs.existsSync(worktree)) fail(`The task's worktree ${worktree || ''} is gone`)
  if (!main || !fs.existsSync(main)) fail(`Your checkout ${main || ''} is not there`)
  if (path.resolve(worktree).toLowerCase() === path.resolve(main).toLowerCase()) fail('That worktree is your checkout itself')
  const head = (await git(worktree, 'rev-parse', 'HEAD')).trim()
  const short = head.slice(0, 10)
  const name = branch || `try/${path.basename(worktree)}`
  const prev = (await git(main, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()

  // what to bring: tracked files changed since the worktree's commit, and new files; the report's list when given
  const pick = list => files?.length ? list.filter(f => files.includes(f)) : list
  const trackedAll = lines(await git(worktree, 'diff', '--name-only', 'HEAD'))
  const newAll = lines(await git(worktree, 'ls-files', '--others', '--exclude-standard'))
  const tracked = pick(trackedAll)
  const added = pick(newAll)
  const left = [...trackedAll, ...newAll].filter(f => !tracked.includes(f) && !added.includes(f))

  // the user's own uncommitted work (new files of theirs are fine unless one is in the way)
  // (status lines are "XY path": not trimmed, as X is a space when only the working copy changed)
  const dirty = (await git(main, 'status', '--porcelain')).split('\n').filter(l => l.trim() && !l.startsWith('??')).map(l => l.slice(3).trim())
  const inTheWay = added.filter(f => fs.existsSync(path.join(main, f)) && !fs.readFileSync(path.join(main, f)).equals(fs.readFileSync(path.join(worktree, f))))
  if (dirty.length && !stash) fail(`Your checkout has uncommitted changes, so nothing was changed: ${dirty.slice(0, 8).join(', ')}${dirty.length > 8 ? ` and ${dirty.length - 8} more` : ''}. Commit them, or ask again with stash (--stash) to put them aside first.`)
  if (inTheWay.length) fail(`These new files of the task already exist in your checkout with other content: ${inTheWay.join(', ')}. Move them away first.`)

  // the branch: an existing one must not be checked out in another worktree, and must line up with the task's commit
  const exists = await ok(git(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`))
  const elsewhere = (await git(main, 'worktree', 'list', '--porcelain')).split(/\n\n+/)
    .find(b => b.includes(`branch refs/heads/${name}\n`) || b.endsWith(`branch refs/heads/${name}`))?.match(/^worktree (.+)$/m)?.[1]
  if (elsewhere && path.resolve(elsewhere).toLowerCase() !== path.resolve(main).toLowerCase()) fail(`${name} is checked out in another worktree (${elsewhere}), so your checkout cannot take it`)
  let base = 'create'
  if (exists) {
    const tip = (await git(main, 'rev-parse', `refs/heads/${name}`)).trim()
    if (tip === head) base = 'same'
    else if (await ok(git(main, 'merge-base', '--is-ancestor', tip, head))) base = 'forward'
    else if (await ok(git(main, 'merge-base', '--is-ancestor', head, tip))) base = 'ahead'
    else fail(`Your ${name} and the task's worktree have different commits (yours ${tip.slice(0, 10)}, the task's ${short}). Sort that out in git first.`)
  }
  const plan = [
    dirty.length ? `put your uncommitted changes aside (git stash, ${dirty.length} file(s))` : '',
    base === 'create' ? `make ${name} at the task's commit ${short}` : `switch to ${name}${base === 'forward' ? ` and move it forward to ${short}` : base === 'ahead' ? ` (yours is ahead of the task's ${short}; the changes go on top of yours)` : ''}`,
    tracked.length || added.length ? `apply ${tracked.length + added.length} changed file(s), uncommitted: ${[...tracked, ...added].join(', ')}` : 'no uncommitted changes to apply (the task\'s work is all in its commits)'
  ].filter(Boolean)
  const out = { branch: name, commit: short, previous: prev, files: [...tracked, ...added], left, plan, stashed: false, identical: null }
  if (dryRun) return out

  if (dirty.length) {
    await git(main, 'stash', 'push', '-u', '-m', `to-local: before ${name} (${new Date().toISOString().slice(0, 16)})`)
    out.stashed = true
  }
  if (base === 'create') {
    await git(main, 'checkout', '-q', '-b', name, head)
    if (branch) await git(main, 'fetch', '-q', remote, branch).then(() => git(main, 'branch', '-q', `--set-upstream-to=${remote}/${branch}`), () => {})
  } else {
    if (prev !== name) await git(main, 'checkout', '-q', name)
    if (base === 'forward') await git(main, 'merge', '-q', '--ff-only', head)
  }
  if (tracked.length) {
    const patch = path.join(os.tmpdir(), `to-local-${process.pid}-${Date.now()}.patch`)
    fs.writeFileSync(patch, await git(worktree, 'diff', '--binary', 'HEAD', '--', ...tracked))
    try {
      await git(main, 'apply', '--check', patch).catch(e => fail(`The task's changes do not apply on your ${name} (${e.stderr?.trim().split('\n')[0] || e.message}). Your checkout is on ${name} with nothing applied.`))
      await git(main, 'apply', patch)
    } finally { fs.rmSync(patch, { force: true }) }
  }
  for (const f of added) {
    fs.mkdirSync(path.dirname(path.join(main, f)), { recursive: true })
    fs.copyFileSync(path.join(worktree, f), path.join(main, f))
  }
  // the same diff on both sides, unless the user's branch was ahead
  out.identical = !tracked.length || (await git(main, 'diff', 'HEAD', '--', ...tracked)) === (await git(worktree, 'diff', 'HEAD', '--', ...tracked))
  return out
}

// One message for a person: what happened, how to go back
export function describe (r, main) {
  return [
    `Your checkout (${main}) is on ${r.branch} at the task's commit ${r.commit}${r.files.length ? `, with its ${r.files.length} uncommitted file(s): ${r.files.join(', ')}` : ', with no uncommitted changes to add'}.`,
    r.identical === false ? 'Your branch was ahead of the task\'s, so its changes went on top of your commits.' : '',
    r.left.length ? `Not brought (not in the builder's report): ${r.left.join(', ')}.` : '',
    r.stashed ? 'Your own uncommitted changes are in git stash (git stash pop brings them back).' : '',
    r.files.some(f => !/\.vue$|\/frontend\//.test(f)) ? 'It changes backend files too, so restart your API server on :3000.' : '',
    `To go back: git stash -u, then git checkout ${r.previous}.`
  ].filter(Boolean).join(' ')
}
