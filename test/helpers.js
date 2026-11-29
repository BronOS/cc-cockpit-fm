'use strict'
// Fakes for the tests: a clock, a shared appStorage, a scripted `fm serve` (a real HTTP server on the unix
// socket the plugin names, started through a fake `ctx.processes`), feed providers and a ctx. No network, no real
// fm, no sleeping: every timer runs on the fake clock, and `until` only spins the event loop for real socket IO.

const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { start } = require('../dist/lib/plugin')

const turn = () => new Promise((r) => setImmediate(r))

/** Spin the event loop until `pred()` holds (real IO only; no timers). */
async function until(pred, what = 'condition', n = 20000) {
  for (let i = 0; i < n; i++) {
    if (await pred()) return
    await turn()
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function turns(n = 50) {
  for (let i = 0; i < n; i++) await turn()
}

/** A clock whose timers fire only on `advance`. */
function fakeClock(startAt = Date.UTC(2026, 10, 29, 12, 0, 0)) {
  let now = startAt
  let seq = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    pending: () => timers.size,
    /** Move time forward by `ms`, firing due timers in order, letting IO settle between them. */
    async advance(ms) {
      const end = now + ms
      for (;;) {
        await turns(20)
        let next = null
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at || (t.at === next[1].at && id < next[0]))) next = [id, t]
        if (!next) break
        timers.delete(next[0])
        now = Math.max(now, next[1].at)
        next[1].fn()
      }
      now = end
      await turns(20)
    },
  }
  return clock
}

/** An in-memory ctx.appStorage per `ccc guide api`; one shared by two windows stands for main's store. */
function fakeAppStorage() {
  const m = new Map()
  return {
    map: m,
    async get(k) {
      return m.has(k) ? structuredClone(m.get(k)) : undefined
    },
    async set(k, v) {
      if (typeof k !== 'string' || k.length < 1 || k.length > 200) throw new RangeError('bad key')
      m.set(k, structuredClone(v))
    },
    async delete(k) {
      m.delete(k)
    },
    async keys() {
      return [...m.keys()]
    },
    async increment(k, by = 1) {
      const cur = m.has(k) ? m.get(k) : 0
      if (typeof cur !== 'number') throw new Error(`${k} is not a number`)
      m.set(k, cur + by)
      return cur + by
    },
  }
}

const lineAnswer = (line, needsReply = false) => ({
  status: 200,
  json: { object: 'chat.completion', model: 'system', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', refusal: null, content: JSON.stringify({ needsReply, line }) } }], usage: { prompt_tokens: 77, completion_tokens: 37, total_tokens: 114 } },
})
// The bodies fm serve answered on macOS 27.2.1 (2026-11-29): overflow, badModel and health measured by dev-rosa;
// guardrail's message is a message recorded from the real model earlier (not captured again here), in the same envelope.
const REAL = {
  overflow: { status: 500, json: { error: { type: 'server_error', code: '500', message: "The session's transcript exceeded the model's context size." } } },
  guardrail: { status: 500, json: { error: { type: 'server_error', code: '500', message: "The model's safety guardrails were triggered." } } },
  badModel: { status: 400, json: { error: { message: "Unknown model 'nope'. Available models: system, pcc. Start fm serve with --model-provider to reach other models.", type: 'invalid_request_error', code: '400' } } },
  health: { status: 200, json: { models: [{ name: 'system', available: true }, { name: 'pcc', reason: 'Private Cloud Compute is not available in this context. Please use the Terminal app.', available: false }], status: 'fm serve is running' } },
}

/**
 * A scripted fm. `fm.health()` and `fm.chat(body, n)` answer `{ status, json }` or `{ hang: true }`; `fm.requests`
 * records every chat body; `fm.inflight` / `fm.maxInflight` count concurrent chats; `fm.listen = false` makes a
 * child that never creates its socket; `fm.exitAtStart = code` one that exits at once; `fm.licensePrompt` one that
 * waits at the license prompt until its stdin is ended, then exits 69.
 */
function fakeFm() {
  const fm = {
    health: () => REAL.health,
    chat: () => lineAnswer('Dana asks you to confirm the staging deploy for Friday.', true),
    requests: [],
    inflight: 0,
    maxInflight: 0,
    listen: true,
    exitAtStart: undefined,
    licensePrompt: false,
    noFm: false,
    children: [],
  }
  let pid = 40000
  fm.start = (socket) => {
    // Which child this server is (0 = the first spawn): `fm.health(index)` may answer per child.
    const index = fm.children.length
    const sockets = new Set()
    const exitListeners = []
    let exited = false
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (exited) return
        const send = (a) => {
          if (a && a.cut) return req.socket.destroy()
          if (!a || a.hang) return
          res.writeHead(a.status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(a.json))
        }
        // A health answer may be a promise too (a check still out when the test acts).
        if (req.method === 'GET' && req.url === '/health') return Promise.resolve(fm.health(index)).then(send)
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          fm.requests.push(body)
          fm.inflight++
          fm.maxInflight = Math.max(fm.maxInflight, fm.inflight)
          res.on('close', () => fm.inflight--)
          // An answer may be a promise: the test then decides when it comes (one request at a time, slowness).
          return Promise.resolve(fm.chat(body, fm.requests.length - 1)).then(send)
        }
        send({ status: 404, json: { error: { message: 'no' } } })
      })
    })
    server.on('connection', (s) => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    })
    if (fm.listen && !fm.licensePrompt) server.listen(socket)
    const exit = (e) => {
      if (exited) return
      exited = true
      server.close()
      // `lingerOnExit`: the dying child's open connections stay open (a request on one waits for its deadline).
      if (!fm.lingerOnExit) for (const s of sockets) s.destroy()
      setImmediate(() => exitListeners.forEach((l) => l(e)))
    }
    const child = {
      pid: ++pid,
      socket,
      write() {},
      // An fm whose license is not agreed asks on stdin and waits; at EOF it disagrees and exits 69 (man fm).
      end: () => {
        if (fm.licensePrompt) setImmediate(() => child.exit(69))
      },
      onData: () => () => {},
      onStderr: () => () => {},
      onExit(l) {
        exitListeners.push(l)
        return () => {}
      },
      // `fm.slowKill`: a kill is recorded and the exit waits for the test's `child.exit()` (a real exit comes later).
      kills: 0,
      kill: () => {
        child.kills++
        if (!fm.slowKill) exit({ code: null, signal: 'SIGKILL' })
      },
      exit: (code) => exit({ code, signal: null }),
      get exited() {
        return exited
      },
    }
    fm.children.push(child)
    if (fm.exitAtStart !== undefined) setImmediate(() => child.exit(fm.exitAtStart))
    return child
  }
  return fm
}

/** ctx.processes over a fake fm: records argv and options, throws when `fm.noFm`. */
function fakeProcesses(fm) {
  const spawned = []
  return {
    spawned,
    spawn(argv, opts) {
      spawned.push({ argv: [...argv], opts })
      // The host's own text for a program it cannot start (src/host/ctx/processes.ts).
      if (fm.noFm) throw new Error('processes: cannot run fm')
      return fm.start(argv[3])
    },
  }
}

/** One feed provider: `items`, `features`, `content(id)` (default: one part, rev from the item). */
function fakeSource(pluginId, items = [], opts = {}) {
  const src = {
    pluginId,
    items: items.map((i) => ({ ...i })),
    features: opts.features || ['content'],
    state: 'ok',
    contentCalls: [],
    content: opts.content || ((id) => {
      const it = src.items.find((x) => x.id === id)
      return it ? { rev: it.rev, parts: [{ from: 'Dana', time: it.time, text: `Full text of ${id}` }] } : null
    }),
  }
  src.handle = {
    describe: async () => ({ label: pluginId }),
    features: async () => [...src.features],
    snapshot: async () => ({ items: src.items.map((i) => ({ ...i })), state: src.state }),
    content: async (id) => {
      src.contentCalls.push(id)
      return src.content(id)
    },
  }
  return src
}

/** `useAll('inbox-feed')` over fake sources: `add`, `remove`, `emit(pluginId, event, data)`. */
function fakeFeedSet(sources = []) {
  const list = [...sources]
  const listeners = new Map()
  const changes = new Set()
  return {
    providers: () => list.map((s) => ({ pluginId: s.pluginId, handle: s.handle })),
    on(event, l) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(l)
      return () => listeners.get(event).delete(l)
    },
    onChange(l) {
      changes.add(l)
      return () => changes.delete(l)
    },
    add(s) {
      list.push(s)
      for (const l of changes) l()
    },
    remove(id) {
      const i = list.findIndex((s) => s.pluginId === id)
      if (i >= 0) list.splice(i, 1)
      for (const l of changes) l()
    },
    emit(pluginId, event, data) {
      for (const l of listeners.get(event) || []) l(structuredClone(data), pluginId)
    },
  }
}

function fakeCtx({ appStorage, storage, set, processes, paused = false }) {
  const ctx = {
    api: 1,
    pluginId: 'bronos.fm',
    settings: { app: { paused }, project: {} },
    appStorage,
    storage,
    processes,
    lines: [],
    emitted: [],
    provided: {},
    commands: {},
    settingsListeners: [],
  }
  ctx.log = { info: (...a) => ctx.lines.push(a.join(' ')), warn: (...a) => ctx.lines.push(a.join(' ')), error: (...a) => ctx.lines.push(a.join(' ')) }
  ctx.services = {
    useAll(name) {
      if (name !== 'inbox-feed') throw new Error(`useAll(${name})`)
      return set
    },
    provide(name, impl) {
      ctx.provided[name] = impl
    },
    emit(name, event, data) {
      if (name !== 'inbox-annotate') throw new Error(`emit on ${name}`)
      ctx.emitted.push({ event, data: structuredClone(data) })
    },
  }
  ctx.onSettingsChange = (l) => {
    ctx.settingsListeners.push(l)
    return () => {}
  }
  ctx.cli = {
    register(name, h) {
      ctx.commands[name] = h
      return () => {}
    },
  }
  ctx.setPaused = (p) => {
    ctx.settings = { app: { paused: p }, project: {} }
    for (const l of ctx.settingsListeners) l(ctx.settings)
  }
  return ctx
}

const roots = []
const windows = []
/** A short temp folder for sockets (macOS caps a socket path at 104 bytes). */
function socketRoot() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-'))
  roots.push(r)
  return r
}
/** After each test: every window disposed (a failed assertion skips the test's own dispose), temp folders removed. */
function cleanup() {
  for (const w of windows.splice(0)) {
    try {
      w.fmw.dispose()
    } catch {}
    // A child whose kill waits for the test (`slowKill`) still ends, so no fake server holds the run open.
    for (const c of w.fm.children) c.exit(null)
  }
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
}

/**
 * One simulated window: its ctx, a fake fm, feed set and processes, and `start`'s instance. Options: `sources`,
 * `appStorage` (share one for two windows), `fm`, `clock`, `processes` (`null`: an app without ctx.processes).
 */
function makeWindow(opts = {}) {
  const clock = opts.clock || fakeClock()
  const fm = opts.fm || fakeFm()
  const set = fakeFeedSet(opts.sources || [])
  const processes = opts.processes === null ? undefined : opts.processes || fakeProcesses(fm)
  // `storage`: the project's ctx.storage (same get/set/delete/keys shape); share one to stand for a reload.
  const ctx = fakeCtx({ appStorage: opts.appStorage || fakeAppStorage(), storage: opts.storage || fakeAppStorage(), set, processes, paused: opts.paused })
  const base = opts.base || socketRoot()
  const fmw = start(ctx, { clock, bases: [base], pid: opts.pid || process.pid })
  const w = {
    ctx,
    fm,
    set,
    clock,
    processes,
    base,
    fmw,
    annotate: ctx.provided['inbox-annotate'],
    annotations: () => ctx.emitted.filter((e) => e.event === 'annotation').map((e) => e.data),
    events: (name) => ctx.emitted.filter((e) => e.event === name).map((e) => e.data),
    status: (json = true) => ctx.commands.fm(json ? ['status', '--json'] : ['status'], { stdin: '', cwd: '/' }),
    /** Call snapshot() (as Inbox does) and wait for the fake model to be ready. */
    async collect() {
      const snap = await w.annotate.snapshot()
      await w.waitReady()
      return snap
    },
    /** Wait for the fake model to be ready (after a snapshot() or an armed start). */
    async waitReady() {
      await until(() => w.processes && w.processes.spawned.length > 0, 'the child spawned')
      // The first health check may race the fake server's listen; then the next one is 2 s later on the clock.
      for (let i = 0; i < 20 && !fmw.serve.ready(); i++) {
        await until(() => fmw.serve.ready(), 'a health check', 500).catch(() => {})
        if (!fmw.serve.ready()) await clock.advance(2000)
      }
      if (!fmw.serve.ready()) throw new Error(`model not ready: ${JSON.stringify(fmw.serve.status())}`)
    },
    dispose: () => fmw.dispose(),
  }
  windows.push(w)
  return w
}

const item = (id, rev, time, extra = {}) => ({ id, rev, time, title: `Title ${id}`, preview: `Preview of ${id}`, ...extra })

module.exports = { until, turns, fakeClock, fakeAppStorage, fakeFm, fakeProcesses, fakeSource, fakeFeedSet, fakeCtx, makeWindow, socketRoot, cleanup, item, lineAnswer, REAL }
