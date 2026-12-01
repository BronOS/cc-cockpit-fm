'use strict'
// The app-wide cache of lines, in `ctx.appStorage`: main owns
// it, so every window reads what any window wrote, and a second window asks the model nothing for revs a first
// one did.
//
// - One key per (source, id): `c:` + base64url(sha256(source NUL id)), 45 characters, under the 200 cap. The
//   value carries `source`, `id`, `rev`, `line` (null: "no line" for that rev, never asked again), `labels`,
//   `basis` ('content' | 'preview'), `fallback` (a preview line made after content kept failing), `at`. It is
//   checked on read: the same Jira key in two projects on two Jira sites is one key, told apart by its rev.
// - Kept to the newest 5,000 by `at`: pruned at start and every 200 writes of this window, when more than 5,500
//   keys are there (reading every value is the only way to see `at`, so not on every write). Both windows may
//   prune at once; deleting the same old key twice is harmless.
// - Claims: before a request a window takes `cl:<hash(source, id, rev)>:<minute>` with the atomic
//   `increment`; 1 means it is this window's. A claim counts for its minute and the two after it, so it holds at
//   least 2 minutes (content up to 25 s and a request up to 30 s; one taken at a minute's end must still hold a full minute later)
//   and at most 3 (a window that died mid-request blocks nobody for long). A claim race at a minute boundary
//   costs one duplicate request to a free local model. A get then set is not atomic
//   across windows, so the cost of a lost race is one duplicate request, never a wrong line: both write the same
//   rev's answer.

const { hash, isObj, own, realClock, why } = require('./util')
const { lineOf, PROMPT_VERSION } = require('./prompt')

const KEEP = 5000
const PRUNE_ABOVE = 5500
const PRUNE_EVERY = 200
const CLAIM_MS = 60000
const BASES = new Set(['content', 'preview'])

const cacheKey = (source, id) => `c:${hash(source, id)}`
const claimBase = (source, id, rev) => `cl:${hash(source, id, rev)}:`

/** A stored value checked against the (source, id) it was read for, or null. */
function entryOf(raw, source, id) {
  if (!isObj(raw) || own(raw, 'source') !== source || own(raw, 'id') !== id) return null
  // Made by an older prompt (FM 0.1.0 stored no `v`): a miss, so it is asked again once and overwritten.
  if (own(raw, 'v') !== PROMPT_VERSION) return null
  const rev = own(raw, 'rev')
  const line = own(raw, 'line')
  const basis = own(raw, 'basis')
  const labels = own(raw, 'labels')
  if (typeof rev !== 'string' || !(line === null || typeof line === 'string') || !BASES.has(basis)) return null
  return {
    source,
    id,
    rev,
    // Read through the same cleaning as a fresh answer: a value an older FM wrote may carry what it now takes out.
    line: line === null ? null : lineOf(line),
    labels: Array.isArray(labels) ? labels.filter((l) => typeof l === 'string' && l.length >= 1 && l.length <= 40).slice(0, 5) : [],
    basis,
    fallback: own(raw, 'fallback') === true,
    at: typeof own(raw, 'at') === 'number' ? own(raw, 'at') : 0,
  }
}

/** `storage`: ctx.appStorage. `opts`: `clock`, `log`. */
function createCache(storage, opts = {}) {
  const clock = opts.clock || realClock
  const log = opts.log || { warn() {} }
  let writes = 0
  let pruning = null
  /** The last known number of `c:` keys (from the last prune, plus this window's new keys): status reads it from memory. */
  let count = null
  /** claim base -> the minute this window took it in */
  const mine = new Map()

  async function get(source, id) {
    try {
      return entryOf(await storage.get(cacheKey(source, id)), source, id)
    } catch (e) {
      log.warn(`cache: get: ${why(e)}`)
      return null
    }
  }

  /**
   * Write `e`. `still()`, when given, is asked right before the write (after any await here): false skips it, so an
   * entry whose rev the caller moved past meanwhile never lands over a newer one. Returns the value, or null.
   */
  async function put(e, still) {
    const value = { source: e.source, id: e.id, rev: e.rev, line: e.line, labels: e.labels || [], basis: e.basis, at: clock.now(), v: PROMPT_VERSION }
    if (e.fallback) value.fallback = true
    const had = count !== null ? await storage.get(cacheKey(e.source, e.id)).catch(() => undefined) : undefined
    if (still && !still()) return null
    await storage.set(cacheKey(e.source, e.id), value)
    if (count !== null && had === undefined) count++
    if (++writes % PRUNE_EVERY === 0) void prune()
    return value
  }

  /** Take the claim for (source, id, rev); true when it is this window's. */
  async function claim(source, id, rev) {
    const base = claimBase(source, id, rev)
    const minute = Math.floor(clock.now() / CLAIM_MS)
    const held = mine.get(base)
    if (held !== undefined && minute - held <= 2) return true
    try {
      // Someone took it in one of the last two minutes and it is not ours: still theirs. Read before the
      // increment, so a lost attempt leaves no key that would block a later attempt.
      for (const m of [minute - 1, minute - 2]) if ((await storage.get(`${base}${m}`)) !== undefined) return false
      const n = await storage.increment(`${base}${minute}`)
      if (n !== 1) return false
      mine.set(base, minute)
      return true
    } catch (e) {
      // A storage failure must not stop the work: at worst a duplicate request.
      log.warn(`cache: claim: ${why(e)}`)
      return true
    }
  }

  /** Let go of this window's claim (after the answer is cached, or when the item goes back to the queue). */
  async function release(source, id, rev) {
    const base = claimBase(source, id, rev)
    const minute = mine.get(base)
    if (minute === undefined) return
    mine.delete(base)
    await Promise.all([storage.delete(`${base}${minute}`), storage.delete(`${base}${minute + 1}`)]).catch(() => {})
  }

  /** Drop claims older than 10 minutes and, past 5,500 lines, the oldest down to 5,000. One at a time. */
  function prune() {
    if (pruning) return pruning
    pruning = (async () => {
      try {
        const keys = await storage.keys()
        const minute = Math.floor(clock.now() / CLAIM_MS)
        const lines = []
        for (const k of keys) {
          if (k.startsWith('c:')) lines.push(k)
          else if (k.startsWith('cl:')) {
            const m = Number(k.slice(k.lastIndexOf(':') + 1))
            if (!Number.isFinite(m) || minute - m > 10) await storage.delete(k).catch(() => {})
          }
        }
        count = lines.length
        if (lines.length <= PRUNE_ABOVE) return
        const dated = []
        for (const k of lines) {
          const v = await storage.get(k).catch(() => undefined)
          dated.push([k, isObj(v) && typeof v.at === 'number' ? v.at : 0])
        }
        dated.sort((a, b) => b[1] - a[1])
        for (const [k] of dated.slice(KEEP)) await storage.delete(k).catch(() => {})
        count = Math.min(lines.length, KEEP)
      } catch (e) {
        log.warn(`cache: prune: ${why(e)}`)
      } finally {
        pruning = null
      }
    })()
    return pruning
  }

  return { get, put, claim, release, prune, size: () => count }
}

module.exports = { createCache, cacheKey, claimBase, entryOf, KEEP, PRUNE_ABOVE, PRUNE_EVERY, CLAIM_MS }
