// Bitbucket writes: retried only when the connection never opened (nothing was sent), never after it did.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { server, setup } from './helpers.mjs'

setup()
const { requestForTests: request } = await server('bitbucket.js')

const fail = code => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
const ok = () => new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { 'content-type': 'application/json' } })
function mockFetch (...steps) {
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push(opts.method)
    const s = steps.shift()
    if (s instanceof Error) throw s
    return s()
  }
  return calls
}

test('a POST whose connection timed out is retried and posts once', async () => {
  const calls = mockFetch(fail('UND_ERR_CONNECT_TIMEOUT'), ok)
  const out = await request('Bearer x', '/repositories/w/r/pullrequests/1/comments', { method: 'POST', body: '{}' })
  assert.deepEqual(out, { id: 1 })
  assert.deepEqual(calls, ['POST', 'POST'])
})

test('a POST that failed after connecting is never resent', async () => {
  const calls = mockFetch(fail('UND_ERR_SOCKET'), ok)
  await assert.rejects(request('Bearer x', '/repositories/w/r/pullrequests/1/comments', { method: 'POST', body: '{}' }), /Could not reach Bitbucket on POST .*UND_ERR_SOCKET/)
  assert.deepEqual(calls, ['POST'])
})

test('a POST that never connects three times gives up with the reason', async () => {
  const calls = mockFetch(fail('ENOTFOUND'), fail('ENOTFOUND'), fail('ENOTFOUND'))
  await assert.rejects(request('Bearer x', '/repositories/w/r/pullrequests/1/comments', { method: 'POST', body: '{}' }), /ENOTFOUND/)
  assert.equal(calls.length, 3)
})

test('credentials only ever go to api.bitbucket.org', async () => {
  await assert.rejects(request('Bearer x', 'https://evil.example/2.0/user'), /Refusing to send Bitbucket credentials/)
})

// Git Credential Manager failing to reach Bitbucket is a network drop (no alert on the first one), not a missing login
test('a network drop in Git Credential Manager is not reported as a missing login', async () => {
  const { gcmFailure } = await server('bitbucket.js')
  const drop = gcmFailure('fatal: An error occurred while sending the request.\n', 128)
  assert.equal(drop.network, true)
  assert.match(drop.message, /network drop, not a missing login/)
  assert.doesNotMatch(drop.message, /No Bitbucket login found/)
  const none = gcmFailure('', 1)
  assert.equal(none.network, undefined)
  assert.match(none.message, /^No Bitbucket login found\..*\(git exited with 1\)$/)
})
