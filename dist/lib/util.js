'use strict'
// Small helpers shared by the host and lib/. A leaf: requires only node built-ins.

const crypto = require('node:crypto')

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** An own property only (a hostile answer can't reach `__proto__` or a getter on the prototype). */
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined)

/** An error (or anything thrown) as one short line for a log: cut to 300 characters. */
const why = (e) => String((e && e.message) || e || 'failed').slice(0, 300)

/** What a failed call of another plugin's logs: a fixed word, never its message (it can carry mail text). */
const failure = (e) => (e && e.timeout ? 'timed out' : 'failed')

/** The real clock; tests pass their own with the same three members. */
const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) }

/**
 * `p`, or a rejection after `ms` on `clock` (another plugin's service has no timeout of its own: "race your
 * own", `ccc guide api`). The rejection is an Error whose `timeout` is true.
 */
function withTimeout(p, ms, what, clock = realClock) {
  let t
  return Promise.race([
    Promise.resolve(p).finally(() => clock.clearTimeout(t)),
    new Promise((_, reject) => {
      t = clock.setTimeout(() => {
        const e = new Error(`${what} did not answer in ${Math.round(ms / 1000)} s`)
        e.timeout = true
        reject(e)
      }, ms)
    }),
  ])
}

/** The item key in memory: one rule for the queue, the held annotations and the host. */
const keyOf = (source, id) => `${source}\u0000${id}`

/** sha256 of the parts joined by NUL, base64url (43 characters): the storage keys' hash. */
const hash = (...parts) => crypto.createHash('sha256').update(parts.join('\u0000')).digest('base64url')

// Zero-width and direction characters (U+200B-200F, U+202A-202E, U+2066-2069): invisible, and the direction ones
// reorder what a row shows (a line could look like another), so they never go into text FM emits.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g

module.exports = { INVISIBLE, failure, isObj, own, why, realClock, withTimeout, keyOf, hash }
