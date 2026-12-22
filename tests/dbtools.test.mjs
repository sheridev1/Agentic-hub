// db_query: one tool over the user's postgres MCP servers (started on first use), found in ~/.claude.json even when the
// repo is listed twice with different case.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-home-'))
const pg = db => ({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', `postgresql://u@localhost/${db}`] })
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
  mcpServers: { staging: pg('staging'), ppl: { command: 'node', args: ['ppl.js'] } },
  projects: {
    'C:/Work/web-app': { mcpServers: { postgres: pg('dev'), postgres_fams_prod: pg('prod'), playwright: { command: 'npx', args: ['-y', '@playwright/mcp@0.0.78'] } } },
    'C:/work/web-app': {}
  }
}))
process.env.USERPROFILE = process.env.HOME = home // Windows and macOS
const { mcpServersFor, isDatabase, dbQueryTool } = await server('dbtools.js')

test('the servers come from user scope and every entry for the repo, whatever its case', () => {
  const s = mcpServersFor(process.platform === 'win32' ? 'C:\\Work\\web-app' : 'C:/Work/web-app')
  assert.deepEqual(Object.keys(s).sort(), ['playwright', 'postgres', 'postgres_fams_prod', 'ppl', 'staging'])
  assert.equal(isDatabase(s.postgres), true)
  assert.equal(isDatabase(s.playwright), false)
})

test('db_query lists only the databases asked for that are set up, and says which is which', () => {
  const fake = (name, description, shape) => ({ name, description, shape })
  const t = dbQueryTool(fake, 'C:/Work/web-app', ['staging', 'postgres_fams_prod', 'playwright', 'postgres_tadweer'])
  assert.equal(t.name, 'db_query')
  assert.deepEqual(t.shape.database.options, ['staging', 'postgres_fams_prod'])
  assert.match(t.description, /- staging: the staging database\n- postgres_fams_prod: FAMS production/)
  assert.equal(dbQueryTool(fake, 'C:/Work/web-app', ['playwright']), null, 'no database, no tool')
})
