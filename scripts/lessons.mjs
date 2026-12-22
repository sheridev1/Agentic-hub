#!/usr/bin/env node
// The review lessons that apply to a change, instead of the whole list: the ones for the whole repo, plus the ones
// whose area (a path glob) matches a changed file. For code-review, the qa agent and builders.
//
//   node scripts/lessons.mjs --diff <checkout or worktree>   files changed there: uncommitted, plus commits ahead of
//                                                             origin/develop (or --base <ref>)
//   node scripts/lessons.mjs src/a.vue src/b.js              these files
//   options: --role builder|checker|qa (default: checker, the reviewers' lessons) · --max <n> (default 25)
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { lessonsFor } from '../server/brain/globs.js'

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const role = opt('--role', 'checker')
const max = Number(opt('--max', 25))
const diffDir = opt('--diff', '')
const base = opt('--base', 'origin/develop')
const data = process.env.AGENT_HUB_DATA || path.resolve(import.meta.dirname, '..', 'data')

let files = args.filter(a => !a.startsWith('--'))
if (diffDir) {
  const git = (...a) => { try { return execFileSync('git', a, { cwd: diffDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return '' } }
  files = [...new Set([
    ...git('diff', '--name-only', 'HEAD').split('\n'),
    ...git('ls-files', '--others', '--exclude-standard').split('\n'),
    ...git('diff', '--name-only', `${base}...HEAD`).split('\n')
  ].map(f => f.trim()).filter(Boolean))]
}

let lessons = []
try { lessons = JSON.parse(fs.readFileSync(path.join(data, 'brain', 'lessons.json'), 'utf8')).map(l => ({ for: ['brain'], hits: 1, caught: 0, ...l })) } catch {}
const all = lessonsFor(lessons, role, files)
const shown = all.slice(0, max)
const forFiles = all.filter(l => l.area).length
console.log(`# Review lessons for this change\n\n${files.length} changed file${files.length === 1 ? '' : 's'}${diffDir ? ` in ${diffDir}` : ''}. ${all.length} lesson${all.length === 1 ? '' : 's'} apply (${all.length - forFiles} for the whole repo, ${forFiles} for these folders)${all.length > shown.length ? `; the ${shown.length} most useful are shown` : ''}. Report a repeat of any of them as a finding.\n`)
for (const l of shown) console.log(`- [${l.id}] ${l.area ? `\`${l.area}\`: ` : ''}${l.text}${l.why ? ` _(learned from: ${l.why})_` : ''}`)
if (!shown.length) console.log('_None apply._')
else console.log('\nA repeat of any of these is a finding: name its [id]. In an Agent Hub task, list the ids the review caught in report_result review.lessons.')
