'use strict'
// HTTP over fm serve's unix socket (node:http with socketPath; never a TCP port: fm serve has no sign-in).
// One request, one deadline on the injected clock, a capped answer. A refusal to connect (no socket yet,
// the child gone) is an error with `socket: true`, a deadline one with `timeout: true`, so the caller can tell
// the server's trouble from the item's; an answer over 1 MiB is `tooBig` (the item's answer, not the server).
// `agent: false`: a fresh connection per request, so no kept-alive socket outlives a child or a restart.

const http = require('node:http')
const { realClock } = require('./util')

const MAX_ANSWER = 1024 * 1024

/**
 * `{ method, path, body?, timeoutMs, clock? }` → `{ status, json }` (`json` null when the answer is not JSON).
 * Rejects on a socket error, a deadline or an answer over 1 MiB.
 */
function request(socketPath, { method = 'GET', path = '/', body, timeoutMs = 60000, clock = realClock }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    let done = false
    const finish = (fn, v) => {
      if (done) return
      done = true
      clock.clearTimeout(timer)
      fn(v)
    }
    const req = http.request({
      socketPath,
      agent: false,
      method,
      path,
      headers: { host: 'localhost', accept: 'application/json', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
    })
    const timer = clock.setTimeout(() => {
      const e = new Error(`${method} ${path}: no answer in ${Math.round(timeoutMs / 1000)} s`)
      e.timeout = true
      finish(reject, e)
      req.destroy()
    }, timeoutMs)
    req.on('error', (err) => {
      const e = new Error(`${method} ${path}: ${err.code || err.message}`)
      e.socket = true
      e.code = err.code
      finish(reject, e)
    })
    req.on('response', (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > MAX_ANSWER) {
          const e = new Error(`${method} ${path}: answer over 1 MiB`)
          e.tooBig = true
          finish(reject, e)
          req.destroy()
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        let json = null
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {}
        finish(resolve, { status: res.statusCode, json })
      })
      res.on('error', (err) => {
        const e = new Error(`${method} ${path}: ${err.message}`)
        e.socket = true
        finish(reject, e)
      })
    })
    if (payload) req.end(payload)
    else req.end()
  })
}

module.exports = { request, MAX_ANSWER }
