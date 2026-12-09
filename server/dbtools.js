// One read-only SQL tool for agent sessions, db_query(database, sql), instead of a postgres MCP server per database
// started with every session. Measured: a session with the builder's 7 MCP servers took 30.9 s to start, 2.4 s with
// none. A database's server (the same `npx @modelcontextprotocol/server-postgres <url>` from ~/.claude.json, which
// runs each query in a READ ONLY transaction) starts on the first query to it, is shared by every session, and stops
// after 15 minutes unused. agent.js's guard still allows only plain reads (one SELECT, WITH or EXPLAIN).
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

const IDLE_MS = 15 * 60e3
const START_MS = 120e3 // npx may fetch the package the first time
const QUERY_MS = 120e3

// What each database is, for the tool's description (from the qa agent's notes); others are listed by name
const ABOUT = {
  staging: 'the staging database',
  postgres: 'the local dev database',
  postgres_tadweer: 'the dev database the local app usually points at (the checkout\'s .env DB_HOST / DB_DATABASE says which one is in use)',
  postgres_fams_prod: 'FAMS production',
  postgres_iwmp: 'IWMP',
  postgres_iwmp_prod: 'IWMP production (ccms), behind an ssh tunnel on localhost:2223 that drops often: an authentication failure means the tunnel is down, not that the data is missing',
  postgres_iwmp_stage: 'IWMP staging',
  postgres_ead: 'EAD'
}

// The user's MCP servers: user scope plus every ~/.claude.json project entry for the repo (the same folder can be
// listed twice with different case, and only one of them holds the servers)
export function mcpServersFor (repoPath) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'))
    const same = k => path.resolve(k).toLowerCase() === path.resolve(repoPath).toLowerCase()
    return Object.assign({}, j.mcpServers || {}, ...Object.entries(j.projects || {}).filter(([k]) => same(k)).map(([, v]) => v.mcpServers || {}))
  } catch { return {} }
}
export const isDatabase = s => (s?.args || []).some(a => /server-postgres/.test(a))

const pool = new Map() // name → { client, ready, usedAt }
setInterval(() => {
  for (const [name, e] of pool) if (Date.now() - e.usedAt > IDLE_MS) { pool.delete(name); e.client.close().catch(() => {}) }
}, 60e3).unref()

async function clientFor (name, server) {
  let e = pool.get(name)
  if (!e) {
    const client = new Client({ name: 'agent-hub', version: '1.0.0' })
    const transport = new StdioClientTransport({ command: server.command, args: server.args || [], env: { ...process.env, ...(server.env || {}) }, stderr: 'ignore' })
    e = { client, usedAt: Date.now() }
    e.ready = Promise.race([client.connect(transport), new Promise((_, no) => setTimeout(() => no(new Error(`${name} did not start in ${START_MS / 1000} s`)), START_MS).unref())])
    pool.set(name, e)
    e.ready.catch(() => { pool.delete(name); client.close().catch(() => {}) })
  }
  await e.ready
  e.usedAt = Date.now()
  return e.client
}

// Run one query on a database (by its MCP server name); returns the server's answer as tool content
export async function runQuery (name, server, sql) {
  const client = await clientFor(name, server)
  try {
    return await client.callTool({ name: 'query', arguments: { sql } }, undefined, { timeout: QUERY_MS })
  } catch (e) {
    // a server that died (a dropped tunnel) is started again on the next query
    if (!/timed? ?out/i.test(e.message)) { pool.get(name)?.client.close().catch(() => {}); pool.delete(name) }
    throw e
  }
}

// The db_query tool for an in-process MCP server (tool from the Agent SDK), over the databases among `names` that the
// user has set up. Null when there are none.
export function dbQueryTool (tool, repoPath, names) {
  const servers = mcpServersFor(repoPath)
  const dbs = names.filter(n => isDatabase(servers[n]))
  if (!dbs.length) return null
  return tool('db_query',
    `Run one read-only SQL query (a single SELECT, WITH or EXPLAIN; keep a small LIMIT) on one database. It replaces the mcp__<database>__query tools. A database starts on its first query (a few seconds), then answers at once. Databases:\n${dbs.map(n => `- ${n}: ${ABOUT[n] || n}`).join('\n')}\nSay which database each fact comes from.`,
    { database: z.enum(dbs), sql: z.string() },
    async a => {
      try {
        const r = await runQuery(a.database, servers[a.database], a.sql)
        return { content: r.content || [{ type: 'text', text: JSON.stringify(r) }], isError: !!r.isError }
      } catch (e) {
        return { content: [{ type: 'text', text: `${a.database}: ${e.message}` }], isError: true }
      }
    })
}

export const runningDatabases = () => [...pool.keys()]
