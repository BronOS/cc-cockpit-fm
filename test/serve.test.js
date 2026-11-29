'use strict'
// The child: argv, the socket folder, health, restart, license, no fm.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { makeWindow, fakeFm, fakeSource, item, until, turns, cleanup, socketRoot, REAL } = require('./helpers')
const { sweep, socketBase, SOCKET_MAX, T } = require('../dist/lib/serve')
const { REQUEST_MS } = require('../dist/lib/engine')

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

test('health: a restart while a health check is still waiting gets checks of its own (never stuck at starting)', async () => {
  const fm = fakeFm()
  // The dying child's connection stays open, so the first child's check waits for its 3 s deadline.
  fm.lingerOnExit = true
  fm.health = (i) => (i === 0 ? { hang: true } : REAL.health)
  const w = makeWindow({ fm })
  await w.annotate.snapshot()
  await turns(50)
  fm.children[0].exit(1)
  await until(() => w.fmw.serve.status().reason === 'restarting', 'restarting')
  await w.clock.advance(T.restartMin)
  assert.equal(w.processes.spawned.length, 2)
  await w.clock.advance(T.healthMs)
  await until(() => w.fmw.serve.ready(), 'the new child ready', 2000)
  w.dispose()
})

test('health: a wedged fm serve (it answered, then answers nothing) is killed after 3 failed checks in a row, then restarted', async () => {
  const fm = fakeFm()
  let wedged = false
  fm.health = (i) => (i === 0 && wedged ? { hang: true } : REAL.health)
  const w = makeWindow({ fm })
  await w.collect()
  await w.clock.advance(T.earlyFor + T.earlyEvery)
  wedged = true
  // One late check, then failed ones every 2 s (each waits its 3 s deadline): three in well under a minute.
  await w.clock.advance(T.lateEvery + 3 * (T.healthMs + T.earlyEvery))
  assert.equal(fm.children[0].exited, true, 'the wedged child is killed')
  await w.clock.advance(T.restartMax)
  assert.equal(w.processes.spawned.length, 2)
  await until(() => w.fmw.serve.ready(), 'the new child ready')
  w.dispose()
})

test('health: a chat request that times out makes FM check the server at once (a wedged one is then killed)', async () => {
  const fm = fakeFm()
  let wedged = false
  fm.health = (i) => (i === 0 && wedged ? { hang: true } : REAL.health)
  fm.chat = () => ({ hang: true })
  const mail = fakeSource('acme.mail', [], { features: [] })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  // Past the early checks: the next scheduled one is 5 minutes away, so only the timeout can bring one sooner.
  await w.clock.advance(T.earlyFor + T.earlyEvery)
  wedged = true
  w.set.emit('acme.mail', 'item', item('a', 'r1', 10))
  await until(() => fm.requests.length === 1, 'the request')
  await w.clock.advance(REQUEST_MS + 3 * (T.healthMs + T.earlyEvery))
  assert.equal(fm.children[0].exited, true)
  w.dispose()
})

test('child: a refused spawn that is not a missing fm (the 16-process cap) is an error, not "no fm", and is tried again', async () => {
  let calls = 0
  const processes = { spawned: [], spawn() { calls++; throw new RangeError('processes: this plugin already runs 16 processes') } }
  const w = makeWindow({ processes })
  await w.annotate.snapshot()
  assert.equal(w.fmw.serve.status().state, 'error')
  await w.clock.advance(T.recheck)
  assert.equal(calls, 2)
  w.dispose()
})

test('sweep: only a real folder owned by this user is removed; a link or a file with the name is left alone', () => {
  const base = socketRoot()
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString()
  const target = fs.mkdtempSync(path.join(base, 'target-'))
  fs.writeFileSync(path.join(target, 'keep'), 'x')
  fs.symlinkSync(target, path.join(base, `bronos-fm-${dead}-link00`))
  fs.writeFileSync(path.join(base, `bronos-fm-${dead}-file00`), 'x')
  fs.mkdirSync(path.join(base, `bronos-fm-${dead}-dir000`))
  assert.equal(sweep(base, 1, process.getuid() + 1), 0, "a folder of another user's is not ours to remove")
  assert.equal(sweep(base, 1), 1)
  assert.deepEqual(fs.readdirSync(base).sort(), [`bronos-fm-${dead}-file00`, `bronos-fm-${dead}-link00`, path.basename(target)].sort())
  assert.ok(fs.existsSync(path.join(target, 'keep')))
})

test('logs: the reason /health gives is kept for the status, never written to the log', async () => {
  const fm = fakeFm()
  let available = false
  fm.health = () => ({ status: 200, json: { models: [{ name: 'system', available, reason: 'MARKER-7 from the API body' }] } })
  const w = makeWindow({ fm })
  await w.annotate.snapshot()
  await until(() => w.fmw.serve.status().state === 'notReady', 'not ready')
  assert.equal(w.fmw.serve.status().reason, 'MARKER-7 from the API body')
  assert.doesNotMatch(w.ctx.lines.join('\n'), /MARKER-7/)
  w.dispose()
})

test('restart: a retiring child is never ready again (its late health answer is ignored), and a second restart() is a no-op', async () => {
  const fm = fakeFm()
  fm.slowKill = true
  const w = makeWindow({ fm })
  await w.collect()
  let release
  fm.health = (i) => (i === 0 ? new Promise((r) => (release = () => r(REAL.health))) : REAL.health)
  w.fmw.serve.trouble()
  await until(() => release, 'a check out')
  w.fmw.serve.restart()
  w.fmw.serve.restart()
  assert.equal(fm.children[0].kills, 1)
  release()
  await turns(50)
  assert.notEqual(w.fmw.serve.status().state, 'ready', 'the retiring child answered, but must not be used')
  fm.children[0].exit(null)
  await turns(20)
  // The killed child's exit keeps the reason it was killed for until the next spawn (a plain crash says "restarting").
  assert.equal(w.fmw.serve.status().reason, 'restarting: a request timed out')
  await w.clock.advance(T.restartMin)
  await until(() => w.fmw.serve.ready(), 'the new child ready')
  assert.equal(w.processes.spawned.length, 2)
  w.dispose()
})

test('health: the real body shape reads as ready', async () => {
  const fm = fakeFm()
  fm.health = () => REAL.health
  const w = makeWindow({ fm })
  await w.collect()
  assert.equal(w.fmw.serve.status().state, 'ready')
  w.dispose()
})
