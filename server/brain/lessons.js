// Lessons: what mistakes taught the agents. Each lesson is one short rule for one or more roles:
//   brain   - the user's corrections of the Brain (a dropped task, a discarded draft, a word in chat)
//   builder - write the code right the first time
//   checker - what to look for in a diff before it becomes a PR
//   qa      - what to try on a preview
// Review lessons come from mistakes that got past us: a reviewer's comment on one of the user's PRs, a
// failed check, a failed preview check, a QA FAIL. The learner (see index.js) writes them; they go into
// those agents' instructions, and into data/review-lessons.md for reviews outside Agent Hub.
import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from '../config.js'
import { load, save } from '../store.js'

export const FOR = ['brain', 'builder', 'checker', 'qa']
const MAX = 150
const short = () => Math.random().toString(36).slice(2, 8)
// before the learner, every lesson was the Brain's: { id, text, at }
let lessons = load('brain/lessons.json', []).map(l => ({ for: ['brain'], origin: 'user', hits: 1, caught: 0, seenAt: l.at, ...l }))
// what the learner has already read (comment ids) and its last runs
let learned = { comments: [], runs: [], ...load('brain/learned.json', {}) }

const MD = path.join(dataDir, 'review-lessons.md')
function persist () {
  // over the cap, forget the lessons that came up least and longest ago (the user's own corrections last)
  if (lessons.length > MAX) {
    const score = l => (l.origin === 'user' ? 1e15 : 0) + (l.hits + l.caught) * 1e12 + (l.seenAt || l.at)
    const keep = new Set([...lessons].sort((a, b) => score(b) - score(a)).slice(0, MAX).map(l => l.id))
    lessons = lessons.filter(l => keep.has(l.id))
  }
  save('brain/lessons.json', lessons)
  writeMarkdown()
}

export const all = () => lessons
export const runs = () => learned.runs
export const forRole = role => lessons.filter(l => l.for.includes(role))
  .sort((a, b) => (b.hits + b.caught) - (a.hits + a.caught) || (b.seenAt || b.at) - (a.seenAt || a.at))
const find = text => lessons.find(l => l.text.trim().toLowerCase() === text.trim().toLowerCase())

export function add ({ text, for: roles, origin = 'review', why = '', url = '', area = '', missedBy = '' }) {
  const same = find(text)
  if (same) return { lesson: reinforce(same.id, { why, url, for: roles, missedBy }), added: false }
  const lesson = { id: short(), text: text.trim(), for: [...new Set(roles)], origin, why, url, area, missedBy, hits: 1, caught: 0, at: Date.now(), seenAt: Date.now() }
  lessons.push(lesson)
  persist()
  return { lesson, added: true }
}

// the same mistake came back: the lesson didn't prevent it. A sharper text may replace the old one.
export function reinforce (id, { text, why, url, for: roles, missedBy, area } = {}) {
  const l = lessons.find(x => x.id === id)
  if (!l) return null
  Object.assign(l, {
    hits: l.hits + 1,
    seenAt: Date.now(),
    ...(text && text.trim() !== l.text ? { text: text.trim(), was: l.text } : {}),
    ...(why ? { why } : {}),
    ...(url ? { url } : {}),
    ...(area !== undefined && area !== l.area && area ? { area } : {}),
    ...(missedBy ? { missedBy } : {}),
    for: [...new Set([...l.for, ...(roles || [])])]
  })
  persist()
  return l
}

export function remove (id) {
  lessons = lessons.filter(l => l.id !== id)
  persist()
}

// a checker found a diff about to repeat a lesson's mistake: the lesson worked
export function caught (ids) {
  let n = 0
  for (const l of lessons) if (ids.includes(l.id)) { l.caught += 1; n++ }
  if (n) persist()
}

export const wasLearned = id => learned.comments.includes(String(id))
export function noteRun (run, commentIds = []) {
  learned.comments = [...new Set([...learned.comments, ...commentIds.map(String)])].slice(-3000)
  learned.runs = [{ at: Date.now(), ...run }, ...learned.runs].slice(0, 30)
  save('brain/learned.json', learned)
}

// The block that goes into an agent's instructions.
// limit and repoWide: a short list (task builders get the 10 most useful whole-repo lessons; the ones for the files they
// change come from scripts/lessons.mjs at review time)
export function textFor (role, { limit = 40, repoWide = false } = {}) {
  const list = forRole(role).filter(l => !repoWide || !l.area).slice(0, limit)
  if (!list.length) return ''
  const line = l => `- [${l.id}]${l.area ? ` (${l.area})` : ''} ${l.text}`
  if (role === 'brain') return `\n\nLessons from the user's earlier corrections (follow them):\n${list.map(l => `- ${l.text}`).join('\n')}`
  const head = {
    builder: 'Lessons from earlier reviews of this repo. Each one is a mistake a reviewer or QA caught after it got past us. Do not repeat them; the ones with a path apply to those files',
    checker: 'Review lessons. Each one is a mistake a reviewer or QA caught after an earlier review missed it. Besides the acceptance criteria, check the diff against every lesson that applies to the files it changes',
    qa: 'Lessons from earlier preview checks and QA reports. Try these on the preview when they apply'
  }[role]
  return `\n\n${head}:\n${list.map(line).join('\n')}`
}

// For reviews outside Agent Hub (Claude Code's ai-developer self-review, /code-review): the same rules as a file.
function writeMarkdown () {
  const list = lessons.filter(l => l.for.some(r => r !== 'brain'))
    .sort((a, b) => (b.hits + b.caught) - (a.hits + a.caught) || (b.seenAt || b.at) - (a.seenAt || a.at))
  const body = list.map(l => `- ${l.area ? `\`${l.area}\`: ` : ''}${l.text}${l.why ? `\n  - Learned from: ${l.why}${l.url ? ` (${l.url})` : ''}` : ''}`).join('\n')
  const text = `# Review lessons\n\nMistakes that reviewers or QA caught on the user's pull requests after they got past review. Check every diff against the ones that apply to the files it changes. Written by Agent Hub's learner; edit or remove lessons on its Team page.\n\n${body || '_None yet._'}\n`
  try { fs.writeFileSync(MD, text) } catch (e) { console.warn('could not write review-lessons.md:', e.message) }
}
writeMarkdown()
