// A task chat whose conversation is long and has gone quiet goes on in a new session, from a summary Agent Hub writes
// from the task's record; inside the hour, or while small, it carries on in the same session.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

const now = Date.now()
const hours = h => now - h * 3600e3
const chat = (id, extra = {}) => ({ id, title: id, repo: 'web-app', cwd: process.cwd(), worktree: true, kind: 'task', status: 'idle', started: true, createdAt: hours(30), updatedAt: now, ...extra })
const task = (id, chatId, over = {}) => ({
  id, kind: 'pr-comments', pr: 6139, prUrl: 'https://bb/6139', chatId, branch: 'feature/FM-8345-events-start-station-filter', title: '#6139 FM-8345 start station filter', status: 'ready', commentIds: [1], newComments: [],
  log: [{ at: hours(20), text: '1 new comment(s) from Emmad Ahmad' }, { at: hours(19), text: 'Report: ready · 2 point(s), 2 fixed or done · QA passed' }],
  commits: [{ sha: '241967882d', message: 'fix: fm-8345 #time 1h 30m keep an event under its own trip', at: hours(18) }],
  result: { status: 'ready', summary: 'Both points fixed.', at: hours(19), points: [{ point: 'station of the trip', verdict: 'fixed', note: 'events_list.js:304 matches by vehicle' }], files: ['src/events_list.js'], committed: '241967882d', qa: { status: 'passed', summary: 'jest 198 pass' }, replies: [{ id: 'r1', text: 'Fixed', postedAt: 1 }, { id: 'r2', text: 'Done' }] },
  ...over
})
setup({
  chats: [
    chat('c-old', { contextTokens: 280_000, lastTurnAt: hours(3) }),
    chat('c-recent', { contextTokens: 280_000, lastTurnAt: now - 10 * 60e3 }),
    chat('c-small', { contextTokens: 90_000, lastTurnAt: hours(3) }),
    chat('c-ask', { kind: 'ask', contextTokens: 280_000, lastTurnAt: hours(3) }),
    chat('c-file', { cwd: 'C:\\tmp\\agent-hub-fresh-wt' })
  ],
  tasks: { tasks: [task('k-old', 'c-old'), task('k-recent', 'c-recent'), task('k-small', 'c-small'), { ...task('k-ask', 'c-ask'), kind: 'ask', ask: { text: 'q', from: 'You' } }, task('k-file', 'c-file')], tickets: [] }
})
const tasks = await server('tasks.js')
const agent = await server('agent.js')

test('quiet over an hour and over 150k tokens: the next turn starts a new session from the summary', async () => {
  assert.equal(await tasks.freshIfStale('c-old'), true)
  const c = agent.getChat('c-old')
  assert.equal(c.started, false)
  assert.notEqual(c.sessionId, 'c-old')
  assert.deepEqual(c.sessions, ['c-old'], 'the old session stays readable')
  assert.match(c.pendingIntro, /grown to about 280k tokens and was quiet for 3 h/)
  assert.match(c.pendingIntro, /PR #6139 \(https:\/\/bb\/6139\), source branch feature\/FM-8345/)
  assert.match(c.pendingIntro, /- \[fixed\] station of the trip: events_list\.js:304/)
  assert.match(c.pendingIntro, /Pushed by Agent Hub: 241967882d/)
  assert.match(c.pendingIntro, /Reply drafts: 1 of 2 posted/)
  assert.match(tasks.status().tasks.find(t => t.id === 'k-old').log.at(-1).text, /New session: the old one had reached 280k tokens and was quiet for 3 h/)
  assert.equal(await tasks.freshIfStale('c-old'), false, 'once is enough: the new session has not run yet')
})

test('inside the hour, below the size, or not a builder: the same session carries on', async () => {
  assert.equal(await tasks.freshIfStale('c-recent'), false)
  assert.equal(await tasks.freshIfStale('c-small'), false)
  assert.equal(await tasks.freshIfStale('c-ask'), false)
  assert.equal(agent.getChat('c-recent').sessionId, undefined)
})

test('a chat from before sizes were recorded is measured from the end of its session file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-home-'))
  const { USERPROFILE, HOME } = process.env
  process.env.USERPROFILE = process.env.HOME = home // Windows and macOS
  try {
    const dir = path.join(home, '.claude', 'projects', 'C--tmp-agent-hub-fresh-wt')
    fs.mkdirSync(dir, { recursive: true })
    const at = new Date(hours(5)).toISOString()
    fs.writeFileSync(path.join(dir, 'c-file.jsonl'), [
      JSON.stringify({ type: 'assistant', timestamp: new Date(hours(6)).toISOString(), message: { usage: { input_tokens: 5, cache_read_input_tokens: 1000 } } }),
      JSON.stringify({ type: 'assistant', timestamp: at, message: { usage: { input_tokens: 10, cache_read_input_tokens: 240_000, cache_creation_input_tokens: 5_000 } } }),
      JSON.stringify({ type: 'user', timestamp: at, message: { content: 'x' } })
    ].join('\n'))
    assert.deepEqual(agent.contextOf('c-file'), { tokens: 245_010, at: Date.parse(at) })
  } finally {
    for (const [k, v] of Object.entries({ USERPROFILE, HOME })) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})
