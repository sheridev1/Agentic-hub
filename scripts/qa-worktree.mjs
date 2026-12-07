#!/usr/bin/env node
// Serve an agent worktree's frontend for QA, next to the user's own dev servers.
//
// The dev servers on localhost:3000 (API) and :5173 (Vite) run the user's main checkout, not the worktree, so a QA
// pass there tests the wrong code. This starts the worktree's own Vite on a free port (5199 and up), with the main
// checkout's .env, and prints how to send the app's :5173 requests to it from Playwright. The API stays the user's
// on :3000, so only frontend changes are covered; a backend change needs its own server.
//
//   node scripts/qa-worktree.mjs start <worktree>   → prints JSON: port, pid, log, the Playwright route snippet
//   node scripts/qa-worktree.mjs stop <worktree>    → stops it
//   node scripts/qa-worktree.mjs status <worktree>
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { parseEnv } from 'node:util'

const [cmd, dirArg] = process.argv.slice(2)
if (!['start', 'stop', 'status'].includes(cmd) || !dirArg) {
  console.error('usage: node qa-worktree.mjs start|stop|status <worktree>')
  process.exit(2)
}
const wt = path.resolve(dirArg)
const main = path.join(os.homedir(), 'Projects', 'web-app') // the user's checkout: its .env
const id = crypto.createHash('sha1').update(wt.toLowerCase()).digest('hex').slice(0, 8)
const dir = path.join(os.tmpdir(), 'agent-hub-qa', id)
const stateFile = path.join(dir, 'state.json')
fs.mkdirSync(dir, { recursive: true })
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return null } }
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const up = port => fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(3000) }).then(r => r.status < 500, () => false)
const free = port => new Promise(resolve => { const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true))).listen(port, '127.0.0.1') })
const snippet = port => `// Playwright (browser_run_code): send the app's Vite requests to the worktree's Vite. Remove the route for the BEFORE pass.
await page.context().route(/^http:\\/\\/localhost:5173\\//, async route => {
  const response = await route.fetch({ url: route.request().url().replace('localhost:5173', 'localhost:${port}') })
  await route.fulfill({ response })
})
// Prove which code is served: fetch('http://localhost:5173/<changed file>.vue') from the page and look for your change.`

if (cmd === 'stop' || cmd === 'status') {
  const s = readState()
  const running = s && alive(s.pid)
  if (cmd === 'status') { console.log(JSON.stringify(running ? { running: true, ...s } : { running: false })); process.exit(0) }
  if (running) {
    try { execFileSync('taskkill', ['/PID', String(s.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { try { process.kill(s.pid) } catch {} }
  }
  fs.rmSync(stateFile, { force: true })
  console.log(JSON.stringify({ stopped: !!running }))
  process.exit(0)
}

// start
if (!fs.existsSync(path.join(wt, 'vite.config.js'))) { console.error(`${wt} has no vite.config.js`); process.exit(1) }
const old = readState()
if (old && alive(old.pid) && await up(old.port)) { console.log(JSON.stringify({ alreadyRunning: true, ...old, playwright: snippet(old.port) }, null, 2)); process.exit(0) }
let port = 5199
while (!(await free(port))) port++
const nm = path.join(wt, 'node_modules')
const deps = fs.existsSync(nm) ? fs.realpathSync(nm) : nm // the shared install the worktree links to
const wrapper = path.join(dir, 'vite.qa.config.mjs')
// a plain path, not a file:// URL, so Vite bundles the worktree's config itself (it imports a folder, which Node can't)
fs.writeFileSync(wrapper, `import base from ${JSON.stringify(path.join(wt, 'vite.config.js').split(path.sep).join('/'))}
export default async env => {
  const c = typeof base === 'function' ? await base(env) : await base
  return {
    ...c,
    cacheDir: ${JSON.stringify(path.join(dir, 'vite-cache'))},
    server: { ...(c.server || {}), port: ${port}, strictPort: true, hmr: false, fs: { ...(c.server?.fs || {}), allow: [${JSON.stringify(wt)}, ${JSON.stringify(deps)}] } }
  }
}
`)
let env = { ...process.env }
try { env = { ...parseEnv(fs.readFileSync(path.join(main, '.env'), 'utf8')), ...process.env } } catch {}
const log = path.join(dir, 'vite.log')
const out = fs.openSync(log, 'w')
const child = spawn(process.execPath, [path.join(nm, 'vite', 'bin', 'vite.js'), '--config', wrapper], { cwd: wt, env, detached: true, stdio: ['ignore', out, out], windowsHide: true })
child.unref()
const state = { worktree: wt, port, pid: child.pid, log, startedAt: new Date().toISOString() }
fs.writeFileSync(stateFile, JSON.stringify(state))
for (let i = 0; i < 90; i++) {
  if (await up(port)) { console.log(JSON.stringify({ ...state, url: `http://localhost:${port}/`, stop: `node ${JSON.stringify(process.argv[1])} stop ${JSON.stringify(wt)}`, playwright: snippet(port) }, null, 2)); process.exit(0) }
  if (!alive(child.pid)) break
  await new Promise(resolve => setTimeout(resolve, 1000))
}
console.error(`Vite did not come up on ${port}. Last lines of ${log}:\n${fs.readFileSync(log, 'utf8').split('\n').slice(-15).join('\n')}`)
try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
fs.rmSync(stateFile, { force: true })
process.exit(1)
