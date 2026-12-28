// The office page: who sits where and what they are doing, from the app's live state; and walking around the desks.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crewOf, doingOf, makeGrid, mistakesOf, seatCrew, stepOf } from '../web/src/office/crew.js'
import { createFight } from '../web/src/office/fight.js'

const now = 1_800_000_000_000
const name = { task: t => ({ key: t.ticket || '', text: t.title }), chat: c => ({ key: '', text: c.title }) }
const chat = (id, over) => ({ id, title: id, kind: 'task', status: 'idle', updatedAt: now - 1000, costUsd: 1, ...over })
const task = (id, over) => ({ id, chatId: `c-${id}`, kind: 'ticket', ticket: `FM-${id}`, title: 'x', status: 'running', ...over })
const crew = (s, over) => crewOf({ chats: [], items: {}, approvals: [], streaming: {}, tasks: { tasks: [] }, ...s }, now, { name, ...over })
const by = (list, id) => list.find(p => p.id === id)

test('a working builder shows the step it is on, and its reviewer or QA sits with the specialists', () => {
  const items = [
    { id: 'u', kind: 'user', ts: now - 9000 },
    { id: 'a', kind: 'tool', name: 'Read', input: { file_path: 'C:\\x\\list.js' }, ts: now - 8000, result: 'ok' },
    { id: 'b', kind: 'tool', name: 'Agent', input: { subagent_type: 'qa', description: 'QA of FM-1' }, ts: now - 5000 },
    { id: 'c', kind: 'tool', name: 'Bash', input: { command: 'npx jest a' }, sub: true, parent: 'b', ts: now - 2000 }
  ]
  const { crew: list } = crew({ chats: [chat('c-1', { status: 'running' })], tasks: { tasks: [task('1', { phase: 'QA' })] }, items: { 'c-1': items } })
  assert.deepEqual([by(list, 'task:1').state, by(list, 'task:1').doing, by(list, 'task:1').step], ['working', 'Handed work to QA tester', 5])
  const qa = by(list, 'helper:b')
  assert.deepEqual([qa.zone, qa.role, qa.doing, qa.parent], ['helpers', 'QA tester', 'Running tests', 'task:1'])
})
test('a specialist leaves when its result is in, and one from a cut-off turn is not shown', () => {
  const done = [{ id: 'b', kind: 'tool', name: 'Agent', input: {}, ts: now - 5000, result: 'ok' }, { id: 'c', kind: 'tool', name: 'Read', input: {}, sub: true, parent: 'b', ts: now - 4000 }]
  const old = [{ id: 'b', kind: 'tool', name: 'Agent', input: {}, ts: now - 50000 }, { id: 'u', kind: 'user', ts: now - 9000 }]
  for (const items of [done, old]) {
    const { crew: list } = crew({ chats: [chat('c-1', { status: 'running' })], tasks: { tasks: [task('1')] }, items: { 'c-1': items } })
    assert.equal(list.filter(p => p.zone === 'helpers').length, 0)
  }
})
test('what waits for the user is told apart: permission, a question, an empty report, ready, failed', () => {
  const st = (t, c = {}, approvals = []) => { const p = by(crew({ chats: [chat('c-1', c)], tasks: { tasks: [task('1', t)] }, approvals }).crew, 'task:1'); return [p.state, p.doing] }
  assert.deepEqual(st({}, { status: 'waiting' }, [{ id: 'x', chatId: 'c-1' }]), ['asking', 'Waiting for your permission'])
  assert.deepEqual(st({ status: 'question', result: { question: 'A or B?' } }), ['asking', 'Has a question for you'])
  assert.deepEqual(st({ status: 'question', result: { points: [] } }), ['asking', 'Stopped without a report'])
  assert.equal(st({ status: 'ready' })[0], 'ready')
  assert.equal(st({ status: 'failed' })[0], 'stuck')
  assert.equal(st({ status: 'question', held: true })[0], 'resting')
})
test('working builders get a desk before finished ones, and old finished work gets none', () => {
  const tasks = Array.from({ length: 10 }, (_, i) => task(String(i), { status: i === 9 ? 'running' : 'ready' }))
  const chats = tasks.map((t, i) => chat(t.chatId, { status: i === 9 ? 'running' : 'idle', updatedAt: i === 0 ? now - 9 * 864e5 : now - i * 1000 }))
  const { crew: list, more } = crew({ chats, tasks: { tasks } })
  const b = list.filter(p => p.zone === 'builders')
  assert.equal(b.length, 8)
  assert.equal(b[0].id, 'task:9')
  assert.equal(by(list, 'task:0'), undefined)
  assert.equal(more, 2)
})
test('the standing staff: the answer desk always, watchers when they are on, the planner', () => {
  const { crew: list } = crew({ brain: { enabled: true, day: null }, watchers: { prwatch: { enabled: true, chatId: 'p' }, pipewatch: { enabled: false } } })
  assert.deepEqual(list.map(p => [p.id, p.state]), [['answers:0', 'resting'], ['prwatch', 'resting'], ['planner', 'resting']])
})
test('people keep their desk; a newcomer takes a free one', () => {
  const p = id => ({ id, zone: 'builders' })
  const a = seatCrew(new Map(), [p('1'), p('2'), p('3')])
  const b = seatCrew(a, [p('4'), p('3'), p('1')])
  assert.deepEqual([b.get('1'), b.get('3'), b.get('4')], ['builders:0', 'builders:2', 'builders:1'])
})
test('steps and tool calls in plain words', () => {
  assert.deepEqual([{ status: 'queued' }, { phase: 'Reading' }, { phase: 'Changing code' }, { phase: 'Lint and tests' }, { phase: 'code-review' }, { phase: 'QA' }, { status: 'ready' }, { status: 'ready', result: { committed: 'abc' } }].map(stepOf), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(doingOf({ name: 'mcp__tasks__db_query' }), 'Querying the database')
  assert.equal(doingOf({ name: 'Edit', input: { file_path: 'a/b/Index.vue' } }), 'Editing Index.vue')
})
test('the way around a desk never goes through it, and a click on a desk ends beside it', () => {
  const desk = { x0: -1, x1: 1, z0: -0.5, z1: 0.5 }
  const g = makeGrid({ x0: -5, x1: 5, z0: -5, z1: 5 }, [desk])
  const way = g.path({ x: 0, z: 3 }, { x: 0, z: -3 })
  let at = { x: 0, z: 3 }
  for (const p of way) {
    for (let k = 0; k <= 20; k++) { const [x, z] = [at.x + (p.x - at.x) * k / 20, at.z + (p.z - at.z) * k / 20]; assert.ok(!(x > desk.x0 && x < desk.x1 && z > desk.z0 && z < desk.z1)) }
    at = p
  }
  assert.ok(Math.hypot(at.x, at.z + 3) < 0.3)
  const end = g.path({ x: 0, z: 3 }, { x: 0, z: 0 }).at(-1)
  assert.ok(g.free(end.x, end.z))
})
test('mistakes come from the task record, and a clean task has none', () => {
  assert.deepEqual(mistakesOf({ status: 'ready', reviewRounds: 1, qaRuns: 1, qaLast: 'passed' }), [])
  assert.deepEqual(mistakesOf({ status: 'ready', reviewRounds: 3, qaRuns: 1, qaLast: 'failed', lessonCatches: ['a', 'b'] }), ['Repeated 2 known mistakes, caught in code review', 'The last QA check failed', 'Code review had to run 3 times'])
})
// plays a whole match: act(f) is what the manager does each frame
const match = act => { let s = 7; const f = createFight(() => (s = s * 16807 % 2147483647) / 2147483647); let time = 0; while (!f.winner && time < 120) { act(f); f.step(1 / 30); time += 1 / 30 } return { f, time } }
test('the fight: who only watches loses, who blocks and hits back wins with more left than who only punches', () => {
  assert.equal(match(() => {}).f.winner, 'foe')
  const wild = match(f => f.punch())
  const smart = match(f => { f.block(f.foeDoes === 'windup'); if (['ready', 'dizzy'].includes(f.foeDoes)) f.punch() })
  assert.equal(smart.f.winner, 'me')
  assert.ok(smart.f.me > wild.f.me, `${smart.f.me} vs ${wild.f.me}`)
  assert.ok(smart.time > 5 && smart.time < 60, String(smart.time))
})
test('the fight: no punch while guarding or too soon after the last one, and none after it is over', () => {
  const f = createFight(() => 0.5)
  f.block(true)
  assert.equal(f.punch(), '')
  f.block(false)
  assert.equal(f.punch(), 'hit')
  assert.equal(f.punch(), '')
  while (!f.winner) f.step(0.1)
  assert.deepEqual([f.me, f.punch(), f.step(1)], [0, '', ''])
})
