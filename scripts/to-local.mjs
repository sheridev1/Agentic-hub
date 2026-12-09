#!/usr/bin/env node
// Bring a task's changes into your own checkout (where your dev servers on :3000 and :5173 run), to try them there:
// the task's branch at its worktree's commit, plus its uncommitted changes. Your uncommitted work is never touched:
// the script refuses, unless --stash puts it aside first. Typing "bring changes to local" in a task's chat in Agent Hub
// does the same.
//
//   node scripts/to-local.mjs <task>            task: a ticket (FM-7688), a PR number (6085), a task id (k-g1r5xd),
//                                               or a worktree folder
//   options: --dry-run (say what it would do) · --stash (put your uncommitted changes aside first)
//            --all (everything changed in the worktree, not just the files in the builder's report)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, toLocal } from '../server/tolocal.js'

const args = process.argv.slice(2)
const flag = f => args.includes(f)
const what = args.find(a => !a.startsWith('--'))
if (!what) {
  console.error('usage: node scripts/to-local.mjs <FM-1234 | PR number | task id | worktree folder> [--dry-run] [--stash] [--all]')
  process.exit(2)
}
const root = path.resolve(import.meta.dirname, '..')
const data = process.env.AGENT_HUB_DATA || path.join(root, 'data')
const config = JSON.parse(fs.readFileSync(process.env.AGENT_HUB_CONFIG || path.join(root, 'config.json'), 'utf8'))
const repo = config.repos.find(r => r.name === (config.tasks?.repo || config.prWatch?.repo)) || config.repos[0]
const main = path.resolve(repo.path.replace(/^~(?=$|[\\/])/, os.homedir()))
const tasks = (() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8')).tasks || [] } catch { return [] } })()

// the newest task that matches and still has its worktree
const key = what.toUpperCase()
const asPath = fs.existsSync(what) ? path.resolve(what).toLowerCase() : ''
const matches = t => asPath ? path.resolve(t.worktree || '.').toLowerCase() === asPath
  : /^K-/.test(key) ? t.id.toUpperCase() === key
    : /^\d+$/.test(what) ? t.pr === Number(what)
      : t.ticket === key || new RegExp(`\\b${key}\\b`, 'i').test(`${t.branch || ''} ${t.prTitle || ''} ${t.title || ''}`)
const task = tasks.find(t => t.kind !== 'ask' && matches(t) && t.worktree && fs.existsSync(t.worktree))
if (!task && !asPath) {
  console.error(`No task with a worktree for ${what}. Pass the worktree folder instead.`)
  process.exit(1)
}
const worktree = task?.worktree || path.resolve(what)
const files = flag('--all') ? null : task?.result?.files?.length ? task.result.files : null

try {
  const r = await toLocal({ worktree, branch: task?.branch, files, main, remote: repo.remote || 'origin', stash: flag('--stash'), dryRun: flag('--dry-run') })
  if (flag('--dry-run')) {
    console.log(`${task ? task.title : worktree}\nWould, in ${main}:\n${r.plan.map((p, i) => `  ${i + 1}. ${p}`).join('\n')}${r.left.length ? `\nNot brought (not in the builder's report; --all brings them): ${r.left.join(', ')}` : ''}`)
  } else console.log(describe(r, main))
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
