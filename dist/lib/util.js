'use strict'
// Small helpers shared by the host and lib/. A leaf: requires only node built-ins.

const crypto = require('node:crypto')

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** An own property only (a hostile answer can't reach `__proto__` or a getter on the prototype). */
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined)

/** An error (or anything thrown) as one short line for a log: cut to 300 characters. */
const why = (e) => String((e && e.message) || e || 'failed').slice(0, 300)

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

module.exports = { isObj, own, why, realClock, withTimeout, keyOf, hash }
