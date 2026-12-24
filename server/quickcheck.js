// The cheap checks before a code-review: ESLint on the changed files, and the Jest and Vitest tests that import them.
// Agent Hub runs them itself, in the task's worktree, so "passed" is a fact and costs no tokens. A tool the repo does not
// have, or that does not finish, is named and never counts as a failure of the change.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MINUTES = 4 // for each of the three
const MANY = 250 // a shared file can be under every test: past this many test files only those of the changed folders run
const CODE = /\.(vue|[cm]?jsx?)$/i
export const isCheckable = f => CODE.test(f)

// a maximum of workers without a minimum makes Vitest 0.34 crash ("minThreads and maxThreads must not conflict") and still exit 0
const env = () => {
  const e = { ...process.env, CI: '1', FORCE_COLOR: '0', NODE_OPTIONS: '--experimental-vm-modules', VITEST_MAX_WORKERS: '2', VITEST_MIN_THREADS: '1', VITEST_MAX_THREADS: '2', VITEST_MIN_FORKS: '1', VITEST_MAX_FORKS: '2' }
  for (const k of Object.keys(e)) if (/^(JIRA_|BITBUCKET_|ANTHROPIC_|APP_PASSWORD|NODE_ENV$)/.test(k)) delete e[k] // Agent Hub's own
  return e
}
const node = (cwd, script, args) => new Promise(resolve => {
  execFile(process.execPath, [script, ...args], { cwd, env: env(), windowsHide: true, timeout: MINUTES * 60e3, maxBuffer: 100e6 }, (err, stdout, stderr) =>
    resolve({ stdout, stderr, late: !!err?.killed, code: err ? err.code ?? 1 : 0 }))
})
const bin = (cwd, ...p) => { const f = path.join(cwd, 'node_modules', ...p); return fs.existsSync(f) ? f : '' }
const lastLine = r => (r.stderr || r.stdout || '').trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`
const plain = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '').trim()

async function lint (cwd, files) {
  const at = bin(cwd, 'eslint', 'bin', 'eslint.js')
  if (!at) return { name: 'Lint', note: 'ESLint is not installed here' }
  const r = await node(cwd, at, ['--format', 'json', '--no-error-on-unmatched-pattern', ...files])
  if (r.late) return { name: 'Lint', note: `did not finish in ${MINUTES} minutes` }
  try {
    const failed = JSON.parse(r.stdout).flatMap(f => f.messages.filter(m => m.severity === 2)
      .map(m => ({ file: path.relative(cwd, f.filePath).replace(/\\/g, '/'), name: `line ${m.line || 0} ${m.ruleId || 'syntax'}`, why: m.message })))
    return { name: 'Lint', total: files.length, failed }
  } catch { return { name: 'Lint', note: `could not run: ${lastLine(r)}` } }
}

async function tests (cwd, name, script, args, out) {
  const r = await node(cwd, script, args)
  if (r.late) return { name, note: `did not finish in ${MINUTES} minutes` }
  let j
  try { j = JSON.parse(fs.readFileSync(out, 'utf8')) } catch { return r.code ? { name, note: `could not run: ${lastLine(r)}` } : { name, total: 0, failed: [] } }
  // Vitest 0.34 calls a file that does not even load "passed", with no tests and the error as its message
  const failed = (j.testResults || []).filter(s => s.status === 'failed' || (s.message && !s.assertionResults?.length)).flatMap(s => {
    const file = path.relative(cwd, s.name).replace(/\\/g, '/')
    const bad = (s.assertionResults || []).filter(a => a.status === 'failed').map(a => ({ file, name: a.fullName || a.title, why: plain(a.failureMessages?.[0]).split('\n').slice(0, 4).join(' ').slice(0, 400) }))
    return bad.length ? bad : [{ file, name: 'the test file does not run', why: plain(s.message).split('\n').filter(Boolean).slice(0, 4).join(' ').slice(0, 400) }]
  })
  // it can crash and still report success, or fail without naming a test: neither is a pass
  const said = plain(`${r.stdout}\n${r.stderr}`)
  if (!failed.length && (r.code || /Unhandled (Error|Rejection)/.test(said))) return { name, note: `could not run to the end: ${(said.match(/^\s*\w*Error: .+$/m)?.[0].trim() || lastLine(r)).slice(0, 200)}` }
  return { name, total: j.numTotalTests || 0, failed }
}

async function jest (cwd, files, dir) {
  const at = bin(cwd, 'jest', 'bin', 'jest.js')
  if (!at) return { name: 'Jest', note: 'not installed here' }
  const js = files.filter(f => !/\.vue$/i.test(f))
  if (!js.length) return null
  const list = await node(cwd, at, ['--listTests', '--findRelatedTests', ...js])
  if (list.late || list.code) return { name: 'Jest', note: list.late ? 'did not finish looking for the tests' : `could not run: ${lastLine(list)}` }
  let suites = [...new Set(list.stdout.split('\n').map(l => l.trim()).filter(l => path.isAbsolute(l)))]
  if (!suites.length) return { name: 'Jest', total: 0, failed: [] }
  const all = suites.length
  if (all > MANY) {
    const near = js.map(f => (f.match(/^src\/modules\/[^/]+\//) || [`${path.posix.dirname(f)}/`])[0])
    suites = suites.filter(s => near.some(n => path.relative(cwd, s).replace(/\\/g, '/').startsWith(n)))
  }
  const left = all - suites.length
  if (!suites.length) return { name: 'Jest', note: `${all} test files use this code, too many to run here, and none is next to it` }
  const out = path.join(dir, 'jest.json')
  const r = await tests(cwd, 'Jest', at, ['--runTestsByPath', ...suites, '--maxWorkers=2', '--coverage=false', '--reporters=default', '--json', `--outputFile=${out}`], out)
  return left ? { ...r, also: `${left} more test files use this code and were not run` } : r
}

async function vitest (cwd, files, dir) {
  const fe = files.filter(f => /\.vue$/i.test(f) || /(^|\/)frontend\//.test(f))
  const at = bin(cwd, 'vitest', 'vitest.mjs')
  if (!fe.length || !at) return null
  const out = path.join(dir, 'vitest.json')
  return tests(cwd, 'Vitest', at, ['related', ...fe, '--run', '--passWithNoTests', '--reporter=default', '--reporter=json', `--outputFile.json=${out}`], out)
}

// one at a time over all tasks, and one after the other: two builders must not fill the laptop with test workers
let queue = Promise.resolve()
export function runChecks (cwd, files) {
  const job = queue.then(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-checks-'))
    try { return [await lint(cwd, files), await jest(cwd, files, dir), await vitest(cwd, files, dir)].filter(Boolean) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  queue = job.catch(() => {})
  return job
}
