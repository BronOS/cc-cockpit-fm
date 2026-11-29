'use strict'
// HTTP over the unix socket: one connection per request, and an over-long answer told apart from socket trouble.

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { request, MAX_ANSWER } = require('../dist/lib/http')
const { socketRoot, cleanup } = require('./helpers')

const open = []
// Servers are closed with their connections even when a test failed (a kept-alive one holds the run open).
test.afterEach(async () => {
  for (const srv of open.splice(0)) {
    srv.closeAllConnections()
    await new Promise((r) => srv.close(r))
  }
  cleanup()
})

async function server(handler) {
  const socket = path.join(socketRoot(), 's.sock')
  const srv = http.createServer(handler)
  open.push(srv)
  await new Promise((r) => srv.listen(socket, r))
  return { socket }
}

test('http: a fresh connection for every request (no keep-alive kept on the socket)', async () => {
  const seen = []
  const s = await server((req, res) => {
    seen.push(req.headers.connection)
    res.end('{}')
  })
  assert.deepEqual(await request(s.socket, { path: '/health', timeoutMs: 5000 }), { status: 200, json: {} })
  await request(s.socket, { path: '/health', timeoutMs: 5000 })
  assert.deepEqual(seen, ['close', 'close'])
})

test('http: an answer over 1 MiB is marked too big, not socket trouble or a timeout', async () => {
  const s = await server((req, res) => res.end('x'.repeat(MAX_ANSWER + 10)))
  await assert.rejects(request(s.socket, { path: '/v1/chat/completions', method: 'POST', body: {}, timeoutMs: 5000 }), (e) => e.tooBig === true && !e.socket && !e.timeout)
})
