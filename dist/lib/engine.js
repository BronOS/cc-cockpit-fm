'use strict'
// The work of one window: what this window's feeds hold,
// what needs a line, one model request at a time, and the `inbox-annotate` v1 events.
//
// Items come from the feed store (lib/sources.js, Inbox's own, over `useAll('inbox-feed')`): after any change of
// a source, `reconcile(pluginId)` compares the source's items with what this window holds. An item needs work
// when this window has no result for its current rev whose basis fits the source's features now: a
// preview-based line is redone once the source shares content, a content-based one is cleared when it stops.
//
// The queue is worked newest `time` first, one entry at a time:
//   1. the cache (another window may have answered): a hit is used without a request, model ready or not;
//   2. with the model ready and no hold, a claim, the cache once more, then content (when the source has the
//      feature, raced at 25 s) or title + preview, then one request (30 s);
//   3. the answer: a line, "no line" (final for that rev), an overflow (once more at half), a runaway (content
//      goes to title + preview at once, title + preview is "no line"), or a retry.
// A request that times out holds every request of this window for 1 minute, doubling to 5 while they keep timing
// out: the abandoned generation still runs in the Mac's one on-device model, so asking on would only queue more.
// Retries of an item are at 1, 5 and 30 minutes; after them a content-based item goes the title + preview way
// (cached as `basis: 'preview', fallback: true`), a preview-based one waits for its next rev. Three
// content nulls in a row from one source back that source off 5 minutes.
//
// Nothing is fetched or asked until a collector has called `snapshot()` (no Inbox, no work), and nothing is
// emitted while Paused. Results for a rev that is no longer the item's are neither cached nor emitted.
// Logs carry counts and states only: never item text, a line or a picture.

const { contentOf } = require('./content')
const { requestBody, answerOf, finishLine } = require('./prompt')
const { keyOf, realClock, withTimeout, why } = require('./util')

const RETRY_MS = Object.freeze([60000, 5 * 60000, 30 * 60000])
const CONTENT_MS = 25000
// The answer is capped (prompt.js ANSWER_TOKENS), so a request takes 1 to 3 s; the rest of the 30 s is room to queue
// behind other users of the Mac's one on-device model (every window has its own fm serve on it; a 13 s answer was
// measured behind another window's queue). Closing the connection does not stop a generation, so a timeout that came
// too soon would only add work to that queue.
const REQUEST_MS = 30000
// After a timeout no request of this window goes out for HOLD_MS[n], n the timeouts in a row (the last one repeats).
const HOLD_MS = Object.freeze([60000, 2 * 60000, 5 * 60000])
const SOURCE_NULLS = 3
const SOURCE_BACKOFF_MS = 5 * 60000
const LOSER_WAIT_MS = 15000
// A source answers at most 30 `content` calls a minute and answers null past that, with no queue; the
// model takes about 1 s an item, so without spacing a first run would hit the limit, take 3 nulls and back the
// source off 5 minutes every 30 items. One call per source every 2 s keeps under it; other sources' items and
// preview items run meanwhile.
const CONTENT_GAP_MS = 2000
const MAX_ANNOTATIONS = 5000
const CLEARED_MAX = 500

/**
 * Whether a result `r` is done for an item whose source has (or not) the `content` feature: a content
 * line needs the feature; a preview line is redone once the source shares content, unless it is the fallback.
 */
function fits(r, hasContent) {
  if (r.basis === 'content') return hasContent
  return !hasContent || r.fallback === true
}

/** Whether a result may be shown now: a preview line stays until a content one replaces it; a content line needs the feature. */
const shows = (r, hasContent) => r.basis === 'preview' || hasContent

/**
 * `deps`: `emit(event, data)` (inbox-annotate), `sources` (getter: the feed store), `cache`, `serve`
 * (`ready()`, `socket`, `trouble()`), `post(socket, body, timeoutMs)` → `{ status, json }`, `clock`, `log`,
 * `paused()`, `onCollect()` (the first `snapshot()` call: start the child).
 */
function createEngine(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const paused = deps.paused || (() => false)
  /** key -> { source, id, rev, time, title, preview, hasContent } for this window's feed items */
  const items = new Map()
  /** key -> result { source, id, rev, line, labels, basis, fallback } this window knows (cache or model) */
  const results = new Map()
  /** key -> { source, id, rev, time, attempts, notBefore, fallback, looked, back } */
  const queue = new Map()
  /** source -> { nulls, notBefore } */
  const sourceState = new Map()
  /** key -> rev given up on (retries spent on the preview basis): waits for the next rev, in memory only */
  const gaveUp = new Map()
  const counters = { requests: 0, cacheHits: 0, lines: { content: 0, preview: 0 }, noLine: {}, contentNulls: 0, overflowRetries: 0, claimsLost: 0 }
  let lastError = null
  /** No model request before this time (a timeout's hold), and the timeouts in a row that set it. */
  let holdUntil = 0
  let holdStreak = 0
  let collected = false
  let busy = false
  let wakeTimer = null
  let immediate = false
  let disposed = false
  let batch = { requests: 0, hits: 0 }
  /** Armed start: a full `sync` is owed once the feeds answered and the cache was read for every item. */
  let pendingSync = false

  const sources = () => (typeof deps.sources === 'function' ? deps.sources() : deps.sources)
  const noteError = (category, code) => {
    lastError = { category, code: code ?? null, at: clock.now() }
  }

  let emitFailed = false
  function emit(event, data) {
    try {
      deps.emit(event, data)
    } catch (e) {
      // A fixed word: a collector's listener can throw its own text (message or name) through the emit. Logged
      // once: while the host unloads FM (its declarations go before its deactivate) every emit is refused.
      if (!emitFailed) log.warn(`emit ${event}: failed (later failures are not logged)`)
      emitFailed = true
    }
  }

  const annotationOf = (r) => ({ source: r.source, id: r.id, rev: r.rev, line: r.line, labels: [...r.labels] })

  /** The annotations this window shows: a line for an item it holds, at the item's current rev. */
  function current() {
    const out = []
    for (const [key, r] of results) {
      if (out.length >= MAX_ANNOTATIONS) break
      const it = items.get(key)
      if (r.line && it && it.rev === r.rev && shows(r, it.hasContent)) out.push(annotationOf(r))
    }
    return out
  }

  function sendCleared(keys) {
    if (keys.length === 0 || paused()) return
    for (let i = 0; i < keys.length; i += CLEARED_MAX) emit('cleared', { keys: keys.slice(i, i + CLEARED_MAX) })
  }

  function enqueue(it) {
    const key = keyOf(it.source, it.id)
    const q = queue.get(key)
    if (q && q.rev === it.rev) {
      q.time = it.time
      return
    }
    // A newer rev replaces the queued one whole (its retries were about the old rev).
    queue.set(key, { source: it.source, id: it.id, rev: it.rev, time: it.time, attempts: 0, notBefore: 0, fallback: false, looked: false, back: false })
  }

  /** Bring this window in line with one source's items now (any change of the source). */
  function reconcile(pluginId) {
    if (disposed) return
    const view = sources() ? sources().get(pluginId) : null
    const cleared = []
    const fresh = new Map()
    if (view) {
      const hasContent = view.features.has('content')
      for (const it of view.items) {
        const from = it.from ? it.from.name || it.from.address || '' : ''
        fresh.set(keyOf(pluginId, it.id), { source: pluginId, id: it.id, rev: it.rev, time: it.time, title: it.title, preview: it.preview || '', from, hasContent })
      }
    }
    for (const [key, it] of items) {
      if (it.source !== pluginId || fresh.has(key)) continue
      // Gone, missing from an ok sync, or the source left: no longer this window's business.
      items.delete(key)
      queue.delete(key)
      gaveUp.delete(key)
      const r = results.get(key)
      results.delete(key)
      if (r && r.line && r.rev === it.rev) cleared.push({ source: r.source, id: r.id })
    }
    for (const [key, it] of fresh) {
      const before = items.get(key)
      items.set(key, it)
      const r = results.get(key)
      if (r && r.rev === it.rev) {
        if (fits(r, it.hasContent)) {
          queue.delete(key)
          continue
        }
        // The basis no longer fits: a content line with sharing off is cleared now; a preview line
        // stays shown until the content one replaces it.
        if (r.basis === 'content') {
          if (r.line && before && before.hasContent) cleared.push({ source: r.source, id: r.id })
          results.delete(key)
        }
      }
      if (gaveUp.get(key) === it.rev) continue
      gaveUp.delete(key)
      enqueue(it)
    }
    sendCleared(cleared)
    wake()
  }

  /** A result for (source, id, rev): kept, cached by the caller, emitted when it is the item's rev now. */
  function apply(r) {
    const key = keyOf(r.source, r.id)
    const it = items.get(key)
    const before = results.get(key)
    if (!it) return
    if (it.rev !== r.rev) return // an answer for an older rev: cached only
    if (!fits(r, it.hasContent)) return
    results.set(key, r)
    const q = queue.get(key)
    if (q && q.rev === r.rev) queue.delete(key)
    if (paused()) return
    if (r.line) emit('annotation', annotationOf(r))
    else if (before && before.line && before.rev === r.rev) sendCleared([{ source: r.source, id: r.id }])
  }

  // ---- the worker -------------------------------------------------------------------------------

  function wake() {
    if (disposed || immediate) return
    immediate = true
    setImmediate(() => {
      immediate = false
      void pump()
    })
  }

  function wakeAt(at) {
    if (wakeTimer !== null) clock.clearTimeout(wakeTimer)
    wakeTimer = clock.setTimeout(() => {
      wakeTimer = null
      wake()
    }, Math.max(0, at - clock.now()))
  }

  /** The next entry to work: a cache look first (no model needed), else a due one when the model is ready. */
  function pick() {
    const now = clock.now()
    let best = null
    let soonest = Infinity
    // A hold stops requests, not cache looks.
    const held = holdUntil > now
    const ready = deps.serve.ready() && !held
    if (held && queue.size > 0) soonest = holdUntil
    for (const q of queue.values()) {
      if (!q.looked) {
        if (!best || best.looked || q.time > best.time) best = q
        continue
      }
      if (best && !best.looked) continue
      const src = sourceState.get(q.source)
      const it = items.get(keyOf(q.source, q.id))
      const usesContent = !!it && it.hasContent && !q.fallback
      const due = Math.max(q.notBefore, src && usesContent ? Math.max(src.notBefore, src.nextContentAt) : 0)
      if (due > now) {
        soonest = Math.min(soonest, due)
        continue
      }
      if (!ready) continue
      if (!best || (best.back && !q.back) || (best.back === q.back && q.time > best.time)) best = q
    }
    return { entry: best, soonest }
  }

  const unlooked = () => {
    for (const q of queue.values()) if (!q.looked) return true
    return false
  }

  async function pump() {
    if (busy || disposed || !collected) return
    if (pendingSync && (paused() || !unlooked())) {
      pendingSync = false
      emit('sync', { annotations: paused() ? [] : current() })
    }
    if (paused()) return
    const { entry, soonest } = pick()
    if (!entry) {
      if (soonest !== Infinity) wakeAt(soonest)
      if (batch.requests || batch.hits) {
        log.info(`batch: ${batch.requests} requests, ${batch.hits} cache hits, queue ${queue.size}`)
        batch = { requests: 0, hits: 0 }
      }
      return
    }
    busy = true
    try {
      if (!entry.looked) await look(entry)
      else await work(entry)
    } catch (e) {
      noteError('internal')
      // The name only: an error met while working an item could carry a piece of it.
      log.warn(`work: internal error (${(e && e.name) || 'Error'})`)
      entry.notBefore = clock.now() + RETRY_MS[0]
    } finally {
      busy = false
      wake()
    }
  }

  const live = (q) => queue.get(keyOf(q.source, q.id)) === q && items.get(keyOf(q.source, q.id))?.rev === q.rev

  /** A cache hit that fits, applied; true when the entry is done. */
  async function fromCache(q) {
    const hit = await deps.cache.get(q.source, q.id)
    if (!live(q)) return true
    const it = items.get(keyOf(q.source, q.id))
    if (hit && hit.rev === q.rev && fits(hit, it.hasContent)) {
      counters.cacheHits++
      batch.hits++
      apply(hit)
      queue.delete(keyOf(q.source, q.id))
      return true
    }
    return false
  }

  async function look(q) {
    q.looked = true
    await fromCache(q)
  }

  function retry(q, it) {
    q.attempts++
    if (q.attempts <= RETRY_MS.length) {
      q.notBefore = clock.now() + RETRY_MS[q.attempts - 1]
      return
    }
    if (!q.fallback && it.hasContent) {
      // Content kept failing: the line is made from title + preview for this rev.
      q.fallback = true
      q.attempts = 0
      q.notBefore = 0
      return
    }
    queue.delete(keyOf(q.source, q.id))
    gaveUp.set(keyOf(q.source, q.id), q.rev)
  }

  async function work(q) {
    if (!live(q)) return void queue.delete(keyOf(q.source, q.id))
    if (await fromCache(q)) return
    if (!(await deps.cache.claim(q.source, q.id, q.rev))) {
      // Another window is on it: to the back, and look in the cache again later.
      counters.claimsLost++
      q.back = true
      q.looked = false
      q.notBefore = clock.now() + LOSER_WAIT_MS
      return
    }
    try {
      if (await fromCache(q)) return
      const it = items.get(keyOf(q.source, q.id))
      // The basis says what the model saw: anything read through `content` (text or a picture) is 'content', so
      // turning sharing off clears it; title + preview alone is 'preview'.
      let basis = 'preview'
      let fallback = q.fallback && it.hasContent
      let input = { title: it.title, preview: it.preview, from: it.from, time: it.time }
      if (it.hasContent && !q.fallback) {
        const got = await fetchContent(q, it)
        if (!live(q)) return
        if (!got) return retry(q, it)
        if (got.parts.length === 0) {
          // Nothing to read (an empty mail, only deleted messages): title + preview now, never retried. With
          // pictures it is still a content line (the model saw them); without, it is done for this rev like a
          // fallback (never redone while the source shares content).
          // The item's time too: the guard counts "tomorrow" in the line from it.
          input = { title: it.title, preview: it.preview, from: it.from, time: it.time, images: got.images }
          if (got.images.length > 0) basis = 'content'
          else fallback = true
        } else {
          input = { title: it.title, parts: got.parts, images: got.images, time: it.time }
          basis = 'content'
        }
      }
      let outcome = await ask(q, input)
      if (outcome.kind === 'later') return // the server's trouble, not the item's: waits for ready
      if (outcome.kind === 'runaway') {
        // The answer ran to the token cap. Asked again the same way it runs away again (temperature 0, and measured
        // 13 times in 13 on one prompt), so it is never retried as it was: a content request goes to title + preview
        // at once, a title + preview one is "no line" for this rev (cached, so other windows do not ask it either).
        if (!live(q)) return
        if (basis === 'content') {
          q.fallback = true
          q.attempts = 0
          q.notBefore = 0
          return
        }
        outcome = { kind: 'noLine', why: 'runaway' }
      }      if (outcome.kind === 'timeout') {
        // A request that never answers counts against the item, so one item can never hold the queue: the first
        // is retried at 1 minute (other items go on once the hold ends), the second moves a content item to title +
        // preview at once, and a preview request that times out twice is "no line" for this rev.
        if (!live(q)) return
        q.timeouts = (q.timeouts || 0) + 1
        // Behind the other items once the hold ends (its retry is due then too, and as the newest it would go first).
        q.back = true
        // Its own schedule: 1 minute, whatever other retries came before.
        if (q.timeouts < 2) return void (q.notBefore = clock.now() + RETRY_MS[0])
        q.timeouts = 0
        // By what this request really was: only a content request has title + preview left to try.
        if (basis === 'content') {
          q.fallback = true
          q.attempts = 0
          q.notBefore = 0
          return
        }
        outcome = { kind: 'noLine', why: 'timeout' }
      }
      if (outcome.kind === 'retry') {
        if (live(q)) retry(q, it)
        return
      }
      const r = { source: q.source, id: q.id, rev: q.rev, line: outcome.kind === 'line' ? outcome.line : null, labels: outcome.kind === 'line' ? outcome.labels : [], basis, fallback: basis === 'preview' && fallback }
      if (r.line) counters.lines[r.basis]++
      else counters.noLine[outcome.why] = (counters.noLine[outcome.why] || 0) + 1
      try {
        // An answer for a rev this window has moved past (or an item that went) is not cached: another window may
        // have cached the newer rev meanwhile, and a get-then-put to check that would race across windows.
        // Asked again inside put(), right before the write: the item may move on while put() reads.
        const current = () => {
          const now = items.get(keyOf(q.source, q.id))
          return !!now && now.rev === r.rev
        }
        if (current()) await deps.cache.put(r, current)
      } catch (e) {
        noteError('cache')
        log.warn(`cache: put: ${why(e)}`)
      }
      // A line for a rev that moved on is cached only; one whose basis no longer fits leaves the entry queued
      // (the source started sharing content mid-request: it is redone from content).
      apply(r)
    } finally {
      await deps.cache.release(q.source, q.id, q.rev).catch(() => {})
    }
  }

  /** The item's content, checked; null on a null, a failure or a bad answer (counted toward the source's backoff). */
  async function fetchContent(q) {
    const handle = sources() ? sources().handle(q.source) : null
    let answer = null
    const st = sourceState.get(q.source) || { nulls: 0, notBefore: 0, nextContentAt: 0 }
    sourceState.set(q.source, st)
    st.nextContentAt = clock.now() + CONTENT_GAP_MS
    if (handle) {
      try {
        answer = await withTimeout(handle.content(q.id), CONTENT_MS, `${q.source} content`, clock)
      } catch (e) {
        answer = undefined
        noteError(e && e.timeout ? 'contentTimeout' : 'content')
      }
    }
    const c = contentOf(answer, q.rev)
    if (c.ok) {
      st.nulls = 0
      return c
    }
    counters.contentNulls++
    if (++st.nulls >= SOURCE_NULLS) {
      st.nulls = 0
      st.notBefore = clock.now() + SOURCE_BACKOFF_MS
    }
    return null
  }

  /** One model request, with the overflow retry at half the text. */
  async function ask(q, input) {
    for (const factor of [1, 0.5]) {
      // Checked right before each request, the overflow retry included: Paused (or a dispose) may have come while
      // the content call or the first request was out. The entry stays queued for later.
      if (disposed || paused()) return { kind: 'later' }
      if (!deps.serve.ready() || !deps.serve.socket) return { kind: 'later' }
      let res
      try {
        counters.requests++
        batch.requests++
        res = await deps.post(deps.serve.socket, requestBody(input, factor), REQUEST_MS)
      } catch (e) {
        if (e && e.tooBig) {
          // The model's answer for this item was too long: the item's trouble, retried later like an error.
          noteError('tooBig')
          q.socketFails = 0
          return { kind: 'retry' }
        }
        if (e && e.timeout) {
          noteError('timeout')
          // The model is busy elsewhere (another client's runaway runs about 3 minutes) or fm serve is stuck. Not a
          // restart: the generation runs in the system's inference service, and measured, the model stayed hung for
          // 12 minutes after fm serve was restarted. A hold instead, and a health check now: a fm serve that stopped
          // answering is restarted by its own checks (serve.js).
          holdUntil = clock.now() + HOLD_MS[Math.min(holdStreak, HOLD_MS.length - 1)]
          holdStreak++
          deps.serve.trouble()
          return { kind: 'timeout' }
        }
        noteError('socket')
        deps.serve.trouble()
        // The server's trouble waits for ready; but /health answering while this request keeps failing on the
        // socket would loop, so the second failure in a row counts against the item like any error.
        q.socketFails = (q.socketFails || 0) + 1
        return q.socketFails >= 2 ? { kind: 'retry' } : { kind: 'later' }
      }
      q.socketFails = 0
      holdStreak = 0
      // The model read non-Latin sender names in Latin letters or as placeholders (lib/prompt.js): the real names go back in before
      // the line is cut.
      const a = answerOf(res.status, res.json, (raw) => finishLine(raw, input))
      if (a.kind === 'overflow') {
        if (factor === 1) {
          counters.overflowRetries++
          continue
        }
        return { kind: 'noLine', why: 'overflow' }
      }
      if (a.kind === 'retry') noteError('http', a.code)
      if (a.kind === 'runaway') noteError('runaway')
      return a
    }
    return { kind: 'noLine', why: 'overflow' }
  }

  return {
    reconcile,
    wake,
    /** inbox-annotate's `snapshot()`: the first call starts the work (no collector, no work). */
    snapshot() {
      if (!collected && !disposed) {
        collected = true
        try {
          if (deps.onCollect) deps.onCollect()
        } catch (e) {
          log.warn(`start: ${why(e)}`)
        }
        wake()
      }
      return { annotations: paused() ? [] : current() }
    },
    /**
     * Start without a `snapshot()` call: a collector asked in an earlier life of this plugin in this project. After
     * a reload of this plugin the app may merge its leave and join into one change, so the collector still counts
     * it as a member and never asks the new instance. Once `ready` (the feeds' snapshots) and the cache reads are
     * done, a full `sync` gives the collector this instance's set.
     */
    arm(ready) {
      if (disposed) return
      if (!collected) {
        collected = true
        try {
          if (deps.onCollect) deps.onCollect()
        } catch (e) {
          log.warn(`start: ${why(e)}`)
        }
      }
      const owe = () => {
        pendingSync = true
        wake()
      }
      Promise.resolve(ready).then(owe, owe)
    },
    /** Paused changed: a `sync` with nothing (the rows go back to previews) or with the cached lines again. */
    pausedChanged() {
      emit('sync', { annotations: paused() ? [] : current() })
      wake()
    },
    status: () => ({ collected, queue: queue.size, items: items.size, annotations: current().length, heldMs: Math.max(0, holdUntil - clock.now()), counters: JSON.parse(JSON.stringify(counters)), lastError }),
    dispose() {
      disposed = true
      if (wakeTimer !== null) clock.clearTimeout(wakeTimer)
    },
  }
}

module.exports = { createEngine, fits, RETRY_MS, CONTENT_MS, REQUEST_MS, HOLD_MS, SOURCE_NULLS, SOURCE_BACKOFF_MS, LOSER_WAIT_MS, CONTENT_GAP_MS }
