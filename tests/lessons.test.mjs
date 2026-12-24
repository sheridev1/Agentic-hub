// Review lessons matched to the changed files, and the daily report.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const at = Date.now() // one time for all: a tie on hits is then kept in this order
const lesson = (id, area, hits = 1) => ({ id, text: `lesson ${id}`, for: ['builder', 'checker'], area, hits, caught: 0, at, origin: 'review' })
const LESSONS = [lesson('all', ''), lesson('mod', 'src/modules/**', 3), lesson('fe', 'src/{frontend,modules/*/frontend}/**', 2), lesson('maps', 'src/frontend/**/maps/**'), lesson('e2e', 'tests/e2e/**'), lesson('dir', 'src/utils')]
const { data } = setup({
  chats: [{ id: 'c1', title: 't', repo: 'web-app', cwd: '.', worktree: true, kind: 'task', status: 'idle', started: true, createdAt: Date.now(), updatedAt: Date.now(), costUsd: 4.5 },
    { id: 'b1', title: 'Brain', repo: 'web-app', cwd: '.', kind: 'brain', status: 'idle', meta: { dayId: new Date().toLocaleDateString('en-CA') }, createdAt: Date.now(), updatedAt: Date.now(), costUsd: 1.25 }],
  tasks: { tasks: [{ id: 'k-1', kind: 'ticket', ticket: 'FM-1', title: 'FM-1 x', chatId: 'c1', status: 'ready', reviewRounds: 2, qaRuns: 1, firstStartedAt: Date.now() - 30 * 60e3, commits: [{ sha: 'abc', at: Date.now() }], log: [{ at: Date.now(), text: 'Report: ready' }], commentIds: [], newComments: [] }], tickets: [] }
})
fs.writeFileSync(path.join(data, 'brain', 'lessons.json'), JSON.stringify(LESSONS))
const { matches, lessonsFor } = await server('brain/globs.js')

test('area globs: ** spans folders, {a,b} is either, a plain folder matches what is in it', () => {
  assert.ok(matches('src/modules/**', 'src/modules/events/api/list.js'))
  assert.ok(!matches('src/modules/**', 'src/frontend/main.js'))
  assert.ok(matches('src/{frontend,modules/*/frontend}/**', 'src/frontend/packages/shared/lists/A.vue'))
  assert.ok(matches('src/{frontend,modules/*/frontend}/**', 'src/modules/events/frontend/Index.vue'))
  assert.ok(!matches('src/{frontend,modules/*/frontend}/**', 'src/modules/events/api/list.js'))
  assert.ok(matches('src/frontend/**/maps/**', 'src/frontend/a/b/maps/Map.vue'))
  assert.ok(!matches('src/frontend/**/maps/**', 'src/frontend/a/lists/List.vue'))
  assert.ok(matches('src/utils', 'src/utils/knex.js'))
  assert.ok(matches('', 'anything.js'), 'no area is the whole repo')
  assert.ok(matches('src/modules/**', 'src\\modules\\x.js'), 'Windows paths too')
})

test('lessons for a change: the whole repo plus the matching folders, most useful first', () => {
  const ids = files => lessonsFor(LESSONS, 'checker', files).map(l => l.id)
  assert.deepEqual(ids(['src/modules/events/api/list.js']), ['mod', 'all'])
  assert.deepEqual(ids(['src/frontend/packages/shared/lists/A.vue']), ['fe', 'all'])
  assert.deepEqual(ids(['src/frontend/x/maps/M.vue', 'tests/e2e/a.spec.js']), ['fe', 'all', 'maps', 'e2e'])
  assert.deepEqual(ids([]), ['all'])
})

test('scripts/lessons.mjs prints only the lessons for the given files', () => {
  const out = execFileSync(process.execPath, [new URL('../scripts/lessons.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'src/modules/events/api/list.js'], { encoding: 'utf8', env: process.env })
  assert.match(out, /2 lessons apply \(1 for the whole repo, 1 for these folders\)/)
  assert.match(out, /lesson mod/)
  assert.doesNotMatch(out, /lesson fe|lesson maps/)
})

test('the daily report: task cost and rounds, minutes to the first commit, the Brain', async () => {
  const tasks = await server('tasks.js')
  const r = tasks.report()
  assert.equal(r.tasks.length, 1)
  assert.deepEqual({ cost: r.tasks[0].costUsd, review: r.tasks[0].reviewRounds, qa: r.tasks[0].qaRuns, min: r.tasks[0].minutesToCommit }, { cost: 4.5, review: 2, qa: 1, min: 30 })
  assert.equal(r.totals.brain, 1.25)
  assert.equal(r.totals.brainSessions, 1)
})
