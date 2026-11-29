'use strict'
// FM's copy of Inbox's feed store and feed checks, where FM's copy differs or was hardened: features answers in
// order, the snapshot-overflow backoff, the checked buffer, bounded scans and the characters taken out.

const test = require('node:test')
const assert = require('node:assert/strict')
const { createSources, MAX_BUFFER, SNAPSHOT_AGAIN_MS } = require('../dist/lib/sources')
const { itemOf } = require('../dist/lib/feed')
const { contentOf } = require('../dist/lib/content')
const { fakeSource, fakeFeedSet, fakeClock, item, turns } = require('./helpers')

const gate = () => {
  let open
  const p = new Promise((r) => (open = r))
  return { p, open }
}

test('features: refreshes that answer out of order never put an older set over a newer one', async () => {
  const src = fakeSource('acme.mail', [item('a', 'r1', 10)])
  const late = []
  let calls = 0
  src.handle.features = () => {
    if (++calls === 1) return Promise.resolve(['content'])
    const g = gate()
    late.push(g)
    return g.p
  }
  const set = fakeFeedSet([src])
  const s = createSources(set, { clock: fakeClock() })
  await s.start()
  assert.ok(s.get('acme.mail').features.has('content'))
  // Two syncs: the first refresh still sees sharing on and answers late; the second sees it turned off.
  set.emit('acme.mail', 'sync', { items: src.items, state: 'ok' })
  set.emit('acme.mail', 'sync', { items: src.items, state: 'ok' })
  await turns(10)
  assert.equal(late.length, 2)
  late[1].open([])
  await turns(10)
  assert.equal(s.get('acme.mail').features.has('content'), false)
  late[0].open(['content'])
  await turns(10)
  assert.equal(s.get('acme.mail').features.has('content'), false, 'the older answer is dropped')
  s.dispose()
})

test('snapshot: a buffer overflow asks the snapshot again once at once, then only after a backoff', async () => {
  const clock = fakeClock()
  const src = fakeSource('acme.mail')
  const gates = []
  src.handle.snapshot = () => {
    const g = gate()
    gates.push(g)
    return g.p
  }
  const set = fakeFeedSet([src])
  const s = createSources(set, { clock })
  void s.start()
  await turns(5)
  const flood = () => {
    for (let i = 0; i <= MAX_BUFFER; i++) set.emit('acme.mail', 'item', item(`i${i}`, 'r1', i + 1))
  }
  flood()
  gates[0].open({ items: [], state: 'ok' })
  await turns(20)
  assert.equal(gates.length, 2, 'asked again at once')
  flood()
  gates[1].open({ items: [], state: 'ok' })
  await turns(20)
  assert.equal(gates.length, 2, 'not a third time at once')
  await clock.advance(SNAPSHOT_AGAIN_MS)
  assert.equal(gates.length, 3)
  gates[2].open({ items: [item('z', 'r1', 5)], state: 'ok' })
  await turns(20)
  assert.deepEqual(s.get('acme.mail').items.map((i) => i.id), ['z'])
  s.dispose()
})

test('snapshot: the backoff timer goes with dispose', async () => {
  const clock = fakeClock()
  const src = fakeSource('acme.mail')
  const gates = []
  src.handle.snapshot = () => {
    const g = gate()
    gates.push(g)
    return g.p
  }
  const set = fakeFeedSet([src])
  const s = createSources(set, { clock })
  void s.start()
  await turns(5)
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i <= MAX_BUFFER; i++) set.emit('acme.mail', 'item', item(`i${i}`, 'r1', i + 1))
    gates[round].open({ items: [], state: 'ok' })
    await turns(20)
  }
  assert.equal(clock.pending(), 1, 'the backoff')
  s.dispose()
  assert.equal(clock.pending(), 0)
})

test('buffer: events during a snapshot are checked before they are held, and only the newest sync is held', async () => {
  const src = fakeSource('acme.mail')
  const g = gate()
  src.handle.snapshot = () => g.p
  const set = fakeFeedSet([src])
  const s = createSources(set, { clock: fakeClock() })
  const started = s.start()
  await turns(5)
  set.emit('acme.mail', 'item', item('long', 'r1', 1, { title: 'T'.repeat(100000) }))
  set.emit('acme.mail', 'item', { junk: true })
  set.emit('acme.mail', 'sync', { items: [item('a', 'r1', 2)], state: 'error', message: 'x' })
  set.emit('acme.mail', 'sync', { items: [item('b', 'r1', 3)], state: 'ok' })
  set.emit('acme.mail', 'item', item('c', 'r1', 4))
  const held = s.buffered('acme.mail')
  assert.equal(held.filter((h) => h.event === 'sync').length, 1, 'only the newest sync')
  assert.ok(JSON.stringify(held).length < 5000, 'held checked and cut, not the raw payloads')
  g.open({ items: [], state: 'ok' })
  await started
  assert.deepEqual(s.get('acme.mail').items.map((i) => i.id), ['c', 'b'])
  s.dispose()
})

test('feed: labels and actions are looked at in bounded numbers', () => {
  const { item: it } = itemOf({ ...item('a', 'r1', 1), labels: [...Array(1000).fill(''), 'late'], actions: [...Array(1000).fill({}), { id: 'late', label: 'Late' }] })
  assert.deepEqual(it.labels, [])
  assert.deepEqual(it.actions, [])
})

test('feed: zero-width and direction characters are taken out of what the feed check keeps, and a content rev still compares', () => {
  const z = String.fromCharCode(0x200b)
  const rlo = String.fromCharCode(0x202e)
  const { item: it } = itemOf({ ...item('a', `r${z}1`, 1), title: `${rlo}Invoice${z} due`, preview: `Pay${rlo} now`, from: { name: `Ann${z}` } })
  assert.equal(it.title, 'Invoice due')
  assert.equal(it.preview, 'Pay now')
  assert.equal(it.from.name, 'Ann')
  assert.equal(it.rev, 'r1')
  assert.equal(contentOf({ rev: `r${z}1`, parts: [{ text: 'x' }] }, it.rev).ok, true)
})
