'use strict'
// One window's bronos.fm: the wiring of ctx to lib/ (feeds, cache, child, engine, the provided service, `ccc fm`).
// `start(ctx, opts)` returns the instance so tests can run two windows in one process; `opts` replaces the
// clock, the socket folders and the `fm` argv[0] (tests only).

const { createSources } = require('./sources')
const { createCache } = require('./cache')
const { createServe } = require('./serve')
const { createEngine } = require('./engine')
const { request } = require('./http')
const cli = require('./cli')
const { realClock, why } = require('./util')

const ANNOTATE = 'inbox-annotate'
const FEED = 'inbox-feed'

function start(ctx, opts = {}) {
  const clock = opts.clock || realClock
  const log = ctx.log || { info() {}, warn() {}, error() {} }
  const disposers = []
  // ctx.settings is replaced on every save, so it is read fresh each time, never kept.
  const paused = () => !!(ctx.settings && ctx.settings.app && ctx.settings.app.paused === true)
  let sources = null
  let engine = null
  const cache = createCache(ctx.appStorage, { clock, log })
  const serve = createServe({
    processes: ctx.processes,
    clock,
    log,
    bases: opts.bases,
    pid: opts.pid,
    argv0: opts.argv0,
    onState: () => engine && engine.wake(),
  })
  engine = createEngine({
    emit: (event, data) => ctx.services.emit(ANNOTATE, event, data),
    sources: () => sources,
    cache,
    serve,
    post: (socket, body, timeoutMs) => request(socket, { method: 'POST', path: '/v1/chat/completions', body, timeoutMs, clock }),
    clock,
    log,
    paused,
    onCollect: () => serve.start(),
  })

  let set = null
  try {
    set = ctx.services.useAll(FEED)
  } catch (e) {
    // An app before 0.9.7 refuses `collects` at load; anything else here means no feeds: run with none.
    log.warn(`useAll(${FEED}): ${why(e)}`)
  }
  let feedsReady = Promise.resolve()
  if (set) {
    sources = createSources(set, { log, clock, onChange: (pluginId) => engine.reconcile(pluginId) })
    feedsReady = sources.start().catch((e) => log.warn(`feeds: start failed (${(e && e.name) || 'Error'})`))
  }

  // "Armed": a collector has called snapshot() in this project before. Kept in the project's storage, so it
  // survives this plugin's reloads and a project without Inbox never arms. An armed FM starts at activation (the
  // app may merge a reload's leave and join, and then the collector never asks the new instance).
  const storage = ctx.storage && typeof ctx.storage.get === 'function' ? ctx.storage : null
  let armed = false
  if (storage) {
    storage.get('armed').then(
      (v) => {
        if (v !== true || armed) return
        armed = true
        log.info('armed: starting without a snapshot() call')
        engine.arm(feedsReady)
      },
      (e) => log.warn(`storage: ${why(e)}`)
    )
  }

  ctx.services.provide(ANNOTATE, {
    describe: async () => ({ label: 'Summary' }),
    features: async () => [],
    snapshot: async () => {
      if (!armed && storage) {
        armed = true
        storage.set('armed', true).catch((e) => log.warn(`storage: ${why(e)}`))
      }
      return engine.snapshot()
    },
  })

  let wasPaused = paused()
  disposers.push(
    ctx.onSettingsChange(() => {
      const p = paused()
      if (p === wasPaused) return
      wasPaused = p
      log.info(`paused: ${p}`)
      engine.pausedChanged()
    })
  )
  const status = () => cli.statusOf(serve, engine, cache, paused())
  disposers.push(ctx.cli.register('fm', (argv) => cli.run(argv, status)))
  void cache.prune()

  return {
    engine,
    serve,
    cache,
    get sources() {
      return sources
    },
    status,
    dispose() {
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      engine.dispose()
      if (sources) sources.dispose()
      serve.stop()
    },
  }
}

module.exports = { start, ANNOTATE, FEED }
