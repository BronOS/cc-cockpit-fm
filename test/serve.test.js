'use strict'
// The child (task 02 rule 1 and 2; spec review A32, A33): argv, the socket folder, health, restart, license, no fm.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { makeWindow, fakeFm, fakeSource, item, until, turns, cleanup, socketRoot, REAL } = require('./helpers')
const { sweep, socketBase, SOCKET_MAX, T } = require('../dist/lib/serve')

test.afterEach(cleanup)

test('child: fm serve --socket in a private folder with a short path, stopped and removed on dispose', async () => {
  const w = makeWindow()
  await w.collect()
  const [{ argv, opts }] = w.processes.spawned
  assert.deepEqual(argv.slice(0, 3), ['fm', 'serve', '--socket'])
  assert.ok(!argv.includes('--host') && !argv.includes('--port'))
  const socket = argv[3]
  assert.ok(Buffer.byteLength(socket) <= SOCKET_MAX, socket)
  const dir = path.dirname(socket)
  assert.equal(opts.cwd, dir)
  assert.match(path.basename(dir), new RegExp(`^bronos-fm-${process.pid}-`))
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  w.dispose()
  await turns()
  assert.equal(w.fm.children[0].exited, true)
  assert.equal(fs.existsSync(dir), false)
})

test('child: a base whose socket path would pass 104 bytes is skipped for the next one', () => {
  const long = path.join('/tmp', 'x'.repeat(90))
  assert.equal(socketBase([long, '/tmp'], 12345), '/tmp')
  assert.equal(socketBase([long], 12345), null)
})

test('child: an exit restarts it after 2 s, then 4 s; a new folder per spawn', async () => {
  const w = makeWindow()
  await w.collect()
  const first = w.processes.spawned[0].argv[3]
  w.fm.children[0].exit(1)
  await until(() => w.fmw.serve.status().state === 'starting', 'restarting')
  await w.clock.advance(T.restartMin - 1)
  assert.equal(w.processes.spawned.length, 1)
  await w.clock.advance(1)
  assert.equal(w.processes.spawned.length, 2)
  assert.notEqual(w.processes.spawned[1].argv[3], first)
  assert.equal(fs.existsSync(path.dirname(first)), false)
  await until(() => w.fmw.serve.ready(), 'ready again')
  w.fm.children[1].exit(1)
  await until(() => !w.fmw.serve.ready())
  await w.clock.advance(T.restartMin * 2 - 1)
  assert.equal(w.processes.spawned.length, 2)
  await w.clock.advance(1)
  assert.equal(w.processes.spawned.length, 3)
  assert.equal(w.fmw.serve.status().restarts, 2)
  w.dispose()
})

test('child: exit 69 is "license not agreed", checked again after 5 minutes, no restart loop', async () => {
  const fm = fakeFm()
  fm.exitAtStart = 69
  const w = makeWindow({ fm })
  await w.annotate.snapshot()
  await until(() => w.fmw.serve.status().state === 'license', 'license state')
  await w.clock.advance(T.recheck - 1)
  assert.equal(w.processes.spawned.length, 1)
  await w.clock.advance(1)
  assert.equal(w.processes.spawned.length, 2)
  const out = await w.status(false)
  assert.match(out.stdout, /license is not agreed \(run: sudo fm license\)/)
  w.dispose()
})

test('child: an fm waiting at its license prompt gets stdin closed and exits 69 (no 10 s kill loop)', async () => {
  const fm = fakeFm()
  fm.licensePrompt = true
  const w = makeWindow({ fm })
  await w.annotate.snapshot()
  await until(() => w.fmw.serve.status().state === 'license', 'license state')
  assert.equal(fm.children[0].exited, true)
  assert.equal(w.fmw.serve.status().restarts, 0)
  w.dispose()
})

test('child: no fm on the PATH idles, checked again every 5 minutes', async () => {
  const fm = fakeFm()
  fm.noFm = true
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 10)])] })
  await w.annotate.snapshot()
  assert.equal(w.fmw.serve.status().state, 'noFm')
  await w.clock.advance(T.recheck)
  assert.equal(w.processes.spawned.length, 2)
  assert.equal(w.fm.requests.length, 0)
  assert.equal(w.annotations().length, 0)
  w.dispose()
})

test('child: an app without ctx.processes leaves FM idle', async () => {
  const w = makeWindow({ processes: null, sources: [fakeSource('acme.mail', [item('a', 'r1', 10)])] })
  const snap = await w.annotate.snapshot()
  assert.deepEqual(snap, { annotations: [] })
  assert.equal(w.fmw.serve.status().state, 'noProcesses')
  await w.clock.advance(T.recheck * 2)
  assert.equal(w.annotations().length, 0)
  w.dispose()
})

test('child: no socket 10 s after the spawn (fm serve runs on without one) is killed and restarted', async () => {
  const fm = fakeFm()
  fm.listen = false
  const w = makeWindow({ fm })
  await w.annotate.snapshot()
  await w.clock.advance(T.noSocketAfter + T.earlyEvery)
  await until(() => fm.children[0].exited, 'the child killed')
  await w.clock.advance(T.restartMin)
  assert.equal(w.processes.spawned.length, 2)
  w.dispose()
})

test('readiness: no request until /health says the system model is available; the reason is kept', async () => {
  const fm = fakeFm()
  let available = false
  fm.health = () => ({ status: 200, json: { models: [{ name: 'system', available, reason: 'assetIsNotReady' }] } })
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 10)])] })
  await w.annotate.snapshot()
  await until(() => w.fmw.serve.status().state === 'notReady', 'not ready')
  assert.equal(w.fmw.serve.status().reason, 'assetIsNotReady')
  await w.clock.advance(T.earlyFor + T.earlyEvery)
  assert.equal(fm.requests.length, 0)
  available = true
  // Past the first 30 s the health check runs every 5 minutes.
  await w.clock.advance(T.lateEvery)
  await until(() => w.annotations().length === 1, 'the annotation')
  assert.equal(fm.requests.length, 1)
  w.dispose()
})

test('sweep: folders of dead host pids are removed at start, live ones and others kept', () => {
  const base = socketRoot()
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString()
  for (const name of [`bronos-fm-${dead}-aaaaaa`, `bronos-fm-${process.pid}-bbbbbb`, 'other-folder']) fs.mkdirSync(path.join(base, name))
  assert.equal(sweep(base, 1), 1)
  assert.deepEqual(fs.readdirSync(base).sort(), [`bronos-fm-${process.pid}-bbbbbb`, 'other-folder'])
})

test('health: the real body shape reads as ready', async () => {
  const fm = fakeFm()
  fm.health = () => REAL.health
  const w = makeWindow({ fm })
  await w.collect()
  assert.equal(w.fmw.serve.status().state, 'ready')
  w.dispose()
})
