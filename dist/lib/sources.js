'use strict'
// Copied from bronos.inbox dist/lib/sources.js (cc-cockpit-inbox master 0d76c40, MIT, same author): FM hears the same
// feeds Inbox does and must check them the same way. Keep the two in step when the feed contract changes.
// FM's changes: a non-ok `sync` adds and updates but drops nothing (a signed-out or failing source's list is
// not news that items went), and `features()` is asked again after every `sync` (a source emits `sync` when its
// "Let other plugins read full items" setting changes, and nothing else announces a change of `features()`);
// `features()` answers are numbered and one that a later call superseded is dropped (an old "content" landing
// after a newer "none" would bring a content line back). Hardened like Inbox's: a failure of another plugin is
// logged as a fixed word, never its message or name (either can carry mail text), and a method that throws at
// once counts as a rejection; events are checked before they are buffered, and an ok `sync` drops what was held
// before it (the buffer is bounded by records and by the items held); a buffer overflow asks the snapshot again
// once at once, then only after a minute; providers are asked in the same step the buffering starts.
// The source store (design-v2 "How it rides on the services mechanism"): one record per `inbox-feed`
// provider, kept in line with the provider set and the `item` / `gone` / `sync` events they emit.
//
// - A source is keyed by the `pluginId` the registry passes with every event and every provider
//   entry, never by a field in the data: a provider cannot place items under another source. Each
//   stored item gets `source` set from that id (`itemOf` drops any `source` the data carried).
// - `describe()` and `features()` are asked once per provider instance: from the moment a plugin id
//   joins the set until it leaves. A plugin that leaves and rejoins (disabled, reloaded, updated) is a
//   new instance, described again. A failed describe falls back to a name built from the id and is
//   asked again with the next `snapshot()` of that source.
// - `snapshot()` is asked when the store starts and for every provider that joins (`onChange`). While
//   a source's snapshot is pending its events are buffered and applied after it, in emit order, so an
//   older snapshot never overwrites a newer `item`. A throwing or late snapshot is that source's error
//   line only; the buffered events are still applied (they are newer than anything Inbox has).
// - `item` replaces the whole item, `gone` removes ids, `sync` replaces the set. A non-ok `sync`
//   (signedOut, error) keeps the last list, marked stale, with its message.
// - Everything coming in is checked by `feed.js` (`itemOf`, `goneOf`, `syncOf`); what they refuse
//   is counted on the source (`refused`, `overCap`), so a refusal shows on its line.
// Nothing here throws on a hostile provider: a bad answer is a state on that source.

const { CAPS, describeOf, featuresOf, itemOf, goneOf, syncOf } = require('./feed')
const { failure, realClock, withTimeout } = require('./util')

const CALL_MS = 10000
// Events buffered for one source while its snapshot is pending. A provider that emits past this
// before answering its snapshot gets its buffer dropped and a second snapshot (bounded memory; the
// second snapshot is newer than every dropped event, so nothing is lost).
const MAX_BUFFER = 2000
// After an overflow the snapshot is asked again at once; a second overflow in a row waits this long (a source
// that floods every snapshot would otherwise be asked in a tight loop).
const SNAPSHOT_AGAIN_MS = 60000
// The items the held syncs (and item events) may carry in all: a few full lists of 1,000.
const MAX_BUFFER_ITEMS = 5000
const EVENTS = ['item', 'gone', 'sync']

/**
 * The store over `set` (`ctx.services.useAll('inbox-feed')`). `opts`: `log` ({ warn }), `onChange(pluginId)`
 * (after any change to a source: an event applied, a snapshot or describe answered, a source left), `callMs`
 * (per-call limit, default 10 s), `clock` (FM: the injected clock). Call `start()` once; `dispose()` unsubscribes.
 */
function createSources(set, opts = {}) {
  const log = opts.log || { warn() {} }
  const onChange = opts.onChange || (() => {})
  const callMs = opts.callMs ?? CALL_MS
  // FM: the deadlines run on the injected clock, the real one by default.
  const clock = opts.clock || realClock
  const wt = (p, ms, what) => withTimeout(p, ms, what, clock)
  /** pluginId -> record (see `newRecord`) */
  const sources = new Map()
  const disposers = []
  let disposed = false

  const changed = (pluginId) => {
    if (disposed) return
    try {
      onChange(pluginId)
    } catch (e) {
      log.warn('sources: change callback failed')
    }
  }

  function newRecord(p) {
    return {
      pluginId: p.pluginId,
      handle: p.handle,
      desc: describeOf(undefined, p.pluginId),
      described: false,
      describing: null,
      features: new Set(),
      /** id -> item, each with `source` = pluginId */
      items: new Map(),
      state: 'ok',
      message: null,
      error: null,
      asOf: null,
      loaded: false,
      refused: 0,
      overCap: 0,
      /** null when no snapshot is pending, else the checked events that came meanwhile: `{ event, rec }` */
      buffer: null,
      overflow: false,
      /** overflows in a row, and the timer of the snapshot asked again after one */
      overflows: 0,
      again: null,
      pending: null,
      /** the number of the latest `features()` call: an answer to an older one is dropped */
      featuresSeq: 0,
    }
  }

  const live = (r) => !disposed && sources.get(r.pluginId) === r
  // A provider's method called at once (in the same step the buffering starts, so no older event can slip into
  // the buffer before the provider is asked), with a throw at once turned into a rejection like any other: never
  // an exception out of join() or start(), whose catch would log it.
  const call = (fn) => {
    try {
      return Promise.resolve(fn())
    } catch (e) {
      return Promise.reject(e)
    }
  }

  /** describe + features once per instance; a failure keeps the fallback and is asked again next snapshot. */
  function describeRecord(r) {
    if (r.described || r.describing) return r.describing || Promise.resolve()
    const seq = ++r.featuresSeq
    r.describing = Promise.all([
      wt(call(() => r.handle.describe()), callMs, `${r.pluginId} describe`),
      wt(call(() => r.handle.features()), callMs, `${r.pluginId} features`).catch(() => []),
    ]).then(
      ([d, f]) => {
        r.describing = null
        if (!live(r)) return
        r.desc = describeOf(d, r.pluginId)
        if (seq === r.featuresSeq) r.features = featuresOf(f)
        r.described = true
        changed(r.pluginId)
      },
      (e) => {
        r.describing = null
        if (live(r)) log.warn(`source ${r.pluginId} describe: ${failure(e)}`)
      }
    )
    return r.describing
  }

  /**
   * Ask `features()` again (after a `sync` event). A changed set is a change of the source; a failure keeps
   * the set it had (a stale read costs one null from `content`).
   */
  function refreshFeatures(r) {
    const seq = ++r.featuresSeq
    Promise.resolve()
      .then(() => wt(call(() => r.handle.features()), callMs, `${r.pluginId} features`))
      .then(
        (f) => {
          if (!live(r) || seq !== r.featuresSeq) return
          const next = featuresOf(f)
          const same = next.size === r.features.size && [...next].every((x) => r.features.has(x))
          if (same) return
          r.features = next
          changed(r.pluginId)
        },
        (e) => {
          if (live(r) && seq === r.featuresSeq) log.warn(`source ${r.pluginId} features: ${failure(e)}`)
        }
      )
  }

  /** Keep at most CAPS.perSource items, the newest by `time`; the rest count in `overCap`. */
  function capItems(r) {
    if (r.items.size <= CAPS.perSource) return
    const keep = [...r.items.values()].sort((a, b) => b.time - a.time).slice(0, CAPS.perSource)
    r.overCap += r.items.size - keep.length
    r.items = new Map(keep.map((it) => [it.id, it]))
  }

  /** A checked Sync (from `syncOf`) applied to the record. */
  function applySync(r, s) {
    r.loaded = true
    r.state = s.state
    r.message = s.state === 'ok' ? null : s.message || null
    r.refused = s.refused
    r.overCap = s.overCap
    // An ok sync is the whole list. A non-ok one carries the last known list: FM adds and updates from it and
    // drops nothing (Inbox's copy replaces the list instead).
    if (s.state === 'ok') {
      r.items = new Map(s.items.map((it) => [it.id, { ...it, source: r.pluginId }]))
      if (s.asOf !== null) r.asOf = s.asOf
    } else {
      for (const it of s.items) r.items.set(it.id, { ...it, source: r.pluginId })
      capItems(r)
    }
    // An answer came: the error line was about a call that failed, this one did not.
    r.error = null
  }

  /** One event's raw data checked (feed.js): what is buffered or applied, never the raw payload. */
  function checkEvent(event, data) {
    if (event === 'item') return itemOf(data)
    if (event === 'gone') return goneOf(data)
    return syncOf(data)
  }

  /** One checked event applied to the record (the record has no snapshot pending). */
  function applyEvent(r, event, rec) {
    if (event === 'item') {
      r.refused += rec.refused
      if (!rec.item) return
      r.items.set(rec.item.id, { ...rec.item, source: r.pluginId })
      capItems(r)
    } else if (event === 'gone') {
      // Ids past the 500 of one event are not applied: refused, like any part of an event Inbox cannot use.
      r.refused += rec.refused + rec.overCap
      for (const id of rec.ids) r.items.delete(id)
    } else if (event === 'sync') {
      applySync(r, rec)
      refreshFeatures(r)
    }
  }

  /**
   * Ask the source's `snapshot()`; events meanwhile are buffered, then applied in order. One snapshot
   * per source at a time (a second call while one is pending shares it). Never rejects.
   */
  function snapshot(pluginId) {
    const r = sources.get(pluginId)
    if (!r || disposed) return Promise.resolve()
    if (r.pending) return r.pending
    if (r.again !== null) {
      clock.clearTimeout(r.again)
      r.again = null
    }
    r.buffer = []
    r.bufferItems = 0
    r.overflow = false
    const describing = describeRecord(r)
    r.pending = (async () => {
      let answer
      let failed = null
      try {
        answer = syncOf(await wt(call(() => r.handle.snapshot()), callMs, `${pluginId} snapshot`))
      } catch (e) {
        failed = e
      }
      // The error line names the source by its described label, so wait for describe first.
      await describing
      if (!live(r)) return
      if (answer) applySync(r, answer)
      else {
        r.error = `${r.desc.label}: the snapshot ${failure(failed)}`
        log.warn(`source ${pluginId} snapshot: ${failure(failed)}`)
      }
      const buffered = r.buffer
      const again = r.overflow
      r.buffer = null
      r.pending = null
      for (const { event, rec } of buffered) applyEvent(r, event, rec)
      changed(pluginId)
      if (!again) {
        r.overflows = 0
        return
      }
      // Asked again at once the first time; a source that overflows every snapshot waits a minute between them.
      if (r.overflows++ === 0) return void (await snapshot(pluginId))
      log.warn(`source ${pluginId}: events overflowed ${r.overflows} snapshots in a row; asking again in a minute`)
      r.again = clock.setTimeout(() => {
        r.again = null
        if (live(r)) void snapshot(pluginId)
      }, SNAPSHOT_AGAIN_MS)
    })()
    return r.pending
  }

  function onEvent(event, data, pluginId) {
    if (disposed || typeof pluginId !== 'string') return
    let r = sources.get(pluginId)
    if (!r) {
      // An event before the onChange that announces its provider: join it now (its snapshot covers
      // anything it emitted before Inbox subscribed), and buffer this event behind that snapshot.
      const p = (providers() || []).find((x) => x.pluginId === pluginId)
      if (!p) return
      r = join(p)
    }
    // Checked first: the buffer holds what feed.js kept (cut and capped), never a raw payload.
    const rec = checkEvent(event, data)
    if (r.buffer) {
      // An ok sync is the whole list, so nothing held before it matters. Everything after the last ok sync is kept:
      // a non-ok sync only adds and updates, and each one's additions count.
      if (event === 'sync' && rec.state === 'ok') {
        r.buffer = []
        r.bufferItems = 0
      }
      // Bounded by records and by the items the held syncs carry; past either, the buffer goes and the snapshot is
      // asked again (it is newer than everything dropped).
      const weight = event === 'sync' ? rec.items.length : 1
      if (r.buffer.length >= MAX_BUFFER || r.bufferItems + weight > MAX_BUFFER_ITEMS) {
        r.buffer = []
        r.bufferItems = 0
        r.overflow = true
      }
      r.buffer.push({ event, rec })
      r.bufferItems += weight
      return
    }
    applyEvent(r, event, rec)
    changed(pluginId)
  }

  /**
   * The providers now, or null when the set refuses to answer: the host drops FM's declarations before its
   * deactivate on unload, and then "no providers" would read as every source leaving (a `cleared` for every line,
   * refused too). A refusal changes nothing; logged once.
   */
  let refusedLogged = false
  function providers() {
    try {
      const list = set.providers()
      return Array.isArray(list) ? list.filter((p) => p && typeof p.pluginId === 'string') : []
    } catch (e) {
      if (!refusedLogged) log.warn('sources: providers() refused; the sources are kept as they are')
      refusedLogged = true
      return null
    }
  }

  function join(p) {
    const r = newRecord(p)
    sources.set(p.pluginId, r)
    void snapshot(p.pluginId)
    return r
  }

  /** Bring the records in line with the providers now; resolves once the joined ones answered their snapshot. */
  async function sync() {
    if (disposed) return
    const list = providers()
    if (list === null) return
    const ids = new Set(list.map((p) => p.pluginId))
    for (const id of [...sources.keys()]) {
      if (ids.has(id)) continue
      // A leaving provider takes its items with it; a late answer to its snapshot is dropped (`live`).
      const gone = sources.get(id)
      if (gone.again !== null) clock.clearTimeout(gone.again)
      sources.delete(id)
      changed(id)
    }
    const pending = []
    for (const p of list) {
      if (!sources.has(p.pluginId)) join(p)
      const r = sources.get(p.pluginId)
      if (r.pending) pending.push(r.pending)
    }
    await Promise.all(pending)
  }

  /** A plain view of one record, items newest first. */
  function view(r) {
    return {
      pluginId: r.pluginId,
      desc: { ...r.desc },
      features: new Set(r.features),
      items: [...r.items.values()].sort((a, b) => b.time - a.time),
      state: r.state,
      message: r.message,
      error: r.error,
      // A list Inbox cannot vouch for: the source is not ok, or its last snapshot failed.
      stale: r.items.size > 0 && (r.state !== 'ok' || r.error !== null),
      asOf: r.asOf,
      loaded: r.loaded,
      pending: r.pending !== null,
      refused: r.refused,
      overCap: r.overCap,
    }
  }

  return {
    /** Subscribe and read every provider now; resolves once their snapshots answered. */
    start() {
      if (disposers.length || disposed) return sync()
      for (const event of EVENTS) disposers.push(set.on(event, (data, pluginId) => onEvent(event, data, pluginId)))
      disposers.push(set.onChange(() => void sync().catch(() => log.warn('sources: sync failed'))))
      return sync()
    },
    sync,
    snapshot,
    /** The handle to call `act` on, or null when the source is not in the set. */
    handle: (pluginId) => (sources.has(pluginId) ? sources.get(pluginId).handle : null),
    get: (pluginId) => (sources.has(pluginId) ? view(sources.get(pluginId)) : null),
    list: () => [...sources.values()].map(view),
    /** The checked events held behind a pending snapshot (`{ event, rec }`, copies), or null: for tests. */
    buffered: (pluginId) => {
      const r = sources.get(pluginId)
      return r && r.buffer ? structuredClone(r.buffer) : null
    },
    dispose() {
      disposed = true
      for (const r of sources.values()) if (r.again !== null) clock.clearTimeout(r.again)
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      sources.clear()
    },
  }
}

module.exports = { createSources, MAX_BUFFER, SNAPSHOT_AGAIN_MS }