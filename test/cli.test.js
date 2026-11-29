'use strict'
// `ccc fm` (task 02 rule 11; spec review A37) and the manifest.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { makeWindow, fakeSource, item, until, cleanup } = require('./helpers')

test.afterEach(cleanup)

test('ccc fm status: model state, paused, queue, cache, counters, pid, last error; --json', async () => {
  const w = makeWindow({ sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  let out = await w.status(false)
  assert.match(out.stdout, /^model: idle/m)
  await w.collect()
  await until(() => w.annotations().length === 1)
  out = await w.status(false)
  for (const re of [/^model: ready$/m, /^paused: no$/m, /this window: 1 items, 1 lines shown, queue 0/, /^cache: \d+ entries \(app-wide\)$/m, /requests 1, cache hits 0, lines from content 0, from preview 1/, /^fm serve: pid \d+, restarts 0$/m, /^last error: none$/m]) assert.match(out.stdout, re)
  const st = JSON.parse((await w.status()).stdout)
  assert.equal(st.model.state, 'ready')
  assert.equal(st.paused, false)
  assert.equal(st.queue, 0)
  assert.equal(st.counters.requests, 1)
  assert.equal(typeof st.model.pid, 'number')
  w.ctx.setPaused(true)
  assert.match((await w.status(false)).stdout, /^paused: yes/m)
})

test('ccc fm: help, and an unknown word exits 2', async () => {
  const w = makeWindow()
  assert.match(w.ctx.commands.fm(['help']).stdout, /ccc fm \[status\] \[--json\]/)
  const bad = w.ctx.commands.fm(['nope'])
  assert.equal(bad.code, 2)
})

test('manifest: id, api, main, the three service keys, Paused, the fm command', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'))
  assert.equal(m.id, 'bronos.fm')
  assert.equal(m.api, 1)
  assert.equal(m.main, 'dist/host.js')
  assert.deepEqual(m.services, { uses: { 'inbox-feed': 2 }, collects: ['inbox-feed'], provides: { 'inbox-annotate': 1 } })
  assert.deepEqual(Object.keys(m.contributes.settings.app.properties), ['paused'])
  assert.equal(m.contributes.settings.app.properties.paused.type, 'boolean')
  assert.equal(m.contributes.settings.app.properties.paused.default, false)
  assert.deepEqual(m.contributes.cli.map((c) => c.name), ['fm'])
  assert.ok(fs.existsSync(path.join(__dirname, '..', m.main)))
})

test('host: activate and deactivate through dist/host.js', async () => {
  const host = require('../dist/host.js')
  const w = makeWindow()
  // makeWindow already started one instance; the host's own runs beside it on the same fake ctx shape.
  const ctx = { ...w.ctx, provided: {}, commands: {} }
  ctx.services = { ...w.ctx.services, provide: (n, impl) => (ctx.provided[n] = impl) }
  ctx.cli = { register: (n, h) => ((ctx.commands[n] = h), () => {}) }
  host.activate(ctx)
  assert.equal(typeof ctx.provided['inbox-annotate'].snapshot, 'function')
  assert.equal(typeof ctx.commands.fm, 'function')
  host.deactivate()
})
