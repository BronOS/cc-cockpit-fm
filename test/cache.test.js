'use strict'
// The cache and the claims.

const test = require('node:test')
const assert = require('node:assert/strict')
const { createCache, cacheKey, entryOf, KEEP, PRUNE_ABOVE, PRUNE_EVERY, CLAIM_MS } = require('../dist/lib/cache')
const { fakeAppStorage, fakeClock } = require('./helpers')

const entry = (id, rev = 'r1') => ({ source: 'acme.mail', id, rev, line: `line ${id}`, labels: [], basis: 'preview' })

test('cache: one hashed key per (source, id) under the 200 cap; the value checked on read', async () => {
  const storage = fakeAppStorage()
  const c = createCache(storage, { clock: fakeClock() })
  const longId = 'x'.repeat(200)
  await c.put({ ...entry(longId), line: 'a line', labels: ['needs-reply'], basis: 'content' })
  const k = cacheKey('acme.mail', longId)
  assert.match(k, /^c:[A-Za-z0-9_-]{43}$/)
  const got = await c.get('acme.mail', longId)
  assert.deepEqual({ ...got, at: 0 }, { source: 'acme.mail', id: longId, rev: 'r1', line: 'a line', labels: ['needs-reply'], basis: 'content', fallback: false, at: 0 })
  // Another (source, id) behind the same key (a collision, or junk) reads as nothing.
  assert.equal(entryOf(storage.map.get(k), 'acme.mail', 'other'), null)
  assert.equal(entryOf({ ...storage.map.get(k), basis: 'guess' }, 'acme.mail', longId), null)
  assert.equal(entryOf('junk', 'acme.mail', longId), null)
})

test('cache: "no line" is stored as line null', async () => {
  const c = createCache(fakeAppStorage(), { clock: fakeClock() })
  await c.put({ ...entry('a'), line: null })
  assert.equal((await c.get('acme.mail', 'a')).line, null)
})

test('cache: pruned to the newest 5,000 past 5,500 entries, at start and every 200 writes', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  for (let i = 0; i < PRUNE_ABOVE + 1; i++) storage.map.set(cacheKey('acme.mail', `i${i}`), { ...entry(`i${i}`), at: i })
  const c = createCache(storage, { clock })
  await c.prune()
  assert.equal(c.size(), KEEP)
  const left = [...storage.map.values()].map((v) => v.at)
  assert.equal(Math.min(...left), PRUNE_ABOVE + 1 - KEEP)
  for (let i = 0; i < PRUNE_ABOVE + 10 - KEEP; i++) storage.map.set(cacheKey('x', `j${i}`), { ...entry(`j${i}`), source: 'x', at: 1e9 + i })
  for (let i = 0; i < PRUNE_EVERY; i++) await c.put(entry(`n${i}`))
  await c.prune()
  assert.equal([...storage.map.keys()].filter((k) => k.startsWith('c:')).length, KEEP)
})

test('claims: the first window wins; the claim holds this minute and the next; released after the answer', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  const a = createCache(storage, { clock })
  const b = createCache(storage, { clock })
  assert.equal(await a.claim('s', 'i', 'r1'), true)
  assert.equal(await b.claim('s', 'i', 'r1'), false)
  assert.equal(await a.claim('s', 'i', 'r1'), true, 'still mine')
  assert.equal(await b.claim('s', 'i', 'r2'), true, 'a new rev is a new claim')
  await clock.advance(CLAIM_MS)
  assert.equal(await b.claim('s', 'i', 'r1'), false, 'taken last minute by another window')
  await a.release('s', 'i', 'r1')
  assert.equal([...storage.map.keys()].filter((k) => k.startsWith('cl:')).length, 1, "only b's r2 claim is left: a lost attempt leaves no key")
  assert.equal(await b.claim('s', 'i', 'r1'), true, 'released: free again')
})

test('claims: a window that died holding a claim blocks the others for 2 to 3 minutes', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  const dead = createCache(storage, { clock })
  const b = createCache(storage, { clock })
  assert.equal(await dead.claim('s', 'i', 'r1'), true)
  assert.equal(await b.claim('s', 'i', 'r1'), false)
  await clock.advance(CLAIM_MS)
  assert.equal(await b.claim('s', 'i', 'r1'), false)
  await clock.advance(CLAIM_MS)
  assert.equal(await b.claim('s', 'i', 'r1'), false)
  await clock.advance(CLAIM_MS)
  assert.equal(await b.claim('s', 'i', 'r1'), true)
})

test('claims: a claim taken at the end of a minute still holds a full 2 minutes later', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  const a = createCache(storage, { clock })
  const b = createCache(storage, { clock })
  await clock.advance(CLAIM_MS - 1000)
  assert.equal(await a.claim('s', 'i', 'r1'), true)
  // 61 s later, two minute boundaries on: a request of up to 60 s is still in flight.
  await clock.advance(61000)
  assert.equal(await b.claim('s', 'i', 'r1'), false)
  assert.equal(await a.claim('s', 'i', 'r1'), true, 'still mine')
  await clock.advance(60000)
  assert.equal(await b.claim('s', 'i', 'r1'), true)
})

test('claims: old claim keys are swept by prune', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  const c = createCache(storage, { clock })
  await c.claim('s', 'i', 'r1')
  await clock.advance(CLAIM_MS * 12)
  await c.prune()
  assert.equal([...storage.map.keys()].filter((k) => k.startsWith('cl:')).length, 0)
})
