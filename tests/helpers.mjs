// Every test file runs in its own process (node --test) with its own data folder and config, so tests never touch
// the real data/ or config.json. Call setup() before importing anything from server/.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')

// seed: { chats: [...], tasks: {...} } written into the data folder before the server modules load
export function setup ({ chats, tasks, config: over = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-'))
  const data = path.join(dir, 'data')
  fs.mkdirSync(path.join(data, 'brain'), { recursive: true })
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  config.tasks = { ...config.tasks, slots: 0, askSlots: 0, ...over.tasks } // nothing launches a real builder or answer agent in a test
  config.prWatch = { ...config.prWatch, enabled: false }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...config, ...over, tasks: config.tasks }))
  if (chats) fs.writeFileSync(path.join(data, 'chats.json'), JSON.stringify(chats))
  if (tasks) fs.writeFileSync(path.join(data, 'tasks.json'), JSON.stringify(tasks))
  Object.assign(process.env, { AGENT_HUB_CONFIG: path.join(dir, 'config.json'), AGENT_HUB_DATA: data, APP_PASSWORD: 'test-password-123' })
  // no Jira calls from tests: empty, not deleted, so config.js loading .env can't put the real token back
  process.env.JIRA_API_TOKEN = ''
  return { dir, data }
}

export const server = file => import(new URL(`../server/${file}`, import.meta.url))

// a throwaway git repo: run git there, quietly
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
export function gitRepo (dir, name) {
  const p = path.join(dir, name)
  git(dir, 'init', '-q', '-b', 'develop', p)
  git(p, 'config', 'user.email', 'test@example.com')
  git(p, 'config', 'user.name', 'test')
  return p
}
