'use strict'
// The work through `start(ctx)`, with
// fake feeds, a scripted fake fm on a real unix socket and a fake clock.

const test = require('node:test')
const { PROMPT_VERSION, ANSWER_TOKENS } = require('../dist/lib/prompt')
const assert = require('node:assert/strict')
const { makeWindow, fakeFm, fakeSource, fakeAppStorage, fakeClock, item, until, turns, cleanup, lineAnswer, REAL } = require('./helpers')
const { RETRY_MS, SOURCE_BACKOFF_MS, REQUEST_MS, HOLD_MS, CONTENT_GAP_MS } = require('../dist/lib/engine')
const { cacheKey } = require('../dist/lib/cache')

test.afterEach(cleanup)

const userText = (body) => {
  const c = body.messages[1].content
  return typeof c === 'string' ? c : c.find((x) => x.type === 'text').text
}
const titled = (fm) => fm.requests.map((b) => userText(b).split('\n')[0].slice('Title: '.length))
const gate = () => {
  let open
  const p = new Promise((r) => (open = r))
  return { p, open }
}

test('no collector, no work: nothing is fetched or asked until snapshot() was called', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 10)])
  const w = makeWindow({ sources: [mail] })
  await turns(100)
  await w.clock.advance(10 * 60000)
  assert.equal(w.processes.spawned.length, 0)
  assert.equal(mail.contentCalls.length, 0)
  assert.equal(w.fm.requests.length, 0)
  await w.collect()
  await until(() => w.annotations().length === 1, 'the annotation')
  w.dispose()
})

test('feeds: items a source held before FM subscribed come from its snapshot()', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 10), item('b', 'r1', 20)])
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1, 'the first annotation')
  await w.clock.advance(CONTENT_GAP_MS)
  await until(() => w.annotations().length === 2, 'two annotations')
  assert.deepEqual(w.annotations().map((a) => a.id).sort(), ['a', 'b'])
  w.dispose()
})

test('annotation: the whole annotation as Inbox documents it; describe and features; snapshot holds the current set', async () => {
  const w = makeWindow({ sources: [fakeSource('acme.mail', [item('a', 'r1', 10)])] })
  assert.deepEqual(await w.annotate.describe(), { label: 'Summary' })
  assert.deepEqual(await w.annotate.features(), [])
  await w.collect()
  await until(() => w.annotations().length === 1)
  assert.deepEqual(w.annotations()[0], { source: 'acme.mail', id: 'a', rev: 'r1', line: 'Dana asks you to confirm the staging deploy for Friday.', labels: ['needs-reply'] })
  assert.deepEqual(await w.annotate.snapshot(), { annotations: [w.annotations()[0]] })
  w.dispose()
})

test('queue: newest time first, one model request at a time', async () => {
  const fm = fakeFm()
  const gates = []
  fm.chat = () => {
    const g = gate()
    gates.push(g)
    return g.p.then(() => lineAnswer('ok'))
  }
  const mail = fakeSource('acme.mail', [item('old', 'r1', 10), item('new', 'r1', 30), item('mid', 'r1', 20)], { features: [] })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  for (let i = 0; i < 3; i++) {
    await until(() => gates.length === i + 1, `request ${i + 1}`)
    await turns(50)
    assert.equal(fm.inflight, 1)
    gates[i].open()
  }
  await until(() => w.annotations().length === 3)
  assert.deepEqual(titled(fm), ['Title new', 'Title mid', 'Title old'])
  assert.equal(fm.maxInflight, 1)
  w.dispose()
})

test('within seconds: with an empty queue an item event is annotated with no timer at all', async () => {
  const mail = fakeSource('acme.mail', [])
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  mail.items.push(item('x', 'r1', 50))
  w.set.emit('acme.mail', 'item', item('x', 'r1', 50))
  await until(() => w.annotations().length === 1, 'the annotation')
  w.dispose()
})

test('queue: a newer rev replaces the queued one; gone removes queued items and clears annotated ones', async () => {
  const fm = fakeFm()
  const g = gate()
  let n = 0
  fm.chat = () => (n++ === 0 ? g.p.then(() => lineAnswer('first')) : lineAnswer('later'))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20), item('c', 'r1', 10)], { features: [] })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  // While "a" is asked: "b" moves to r2 (replaces r1 in the queue), "c" goes.
  w.set.emit('acme.mail', 'item', item('b', 'r2', 25, { preview: 'Preview of b, r2' }))
  w.set.emit('acme.mail', 'gone', { ids: ['c'] })
  await turns(50)
  g.open()
  await until(() => w.annotations().length === 2)
  assert.deepEqual(w.annotations().map((a) => `${a.id}@${a.rev}`), ['a@r1', 'b@r2'])
  assert.equal(fm.requests.length, 2)
  assert.match(userText(fm.requests[1]), /Preview of b, r2/)
  w.set.emit('acme.mail', 'gone', { ids: ['a'] })
  await until(() => w.events('cleared').length === 1)
  assert.deepEqual(w.events('cleared')[0], { keys: [{ source: 'acme.mail', id: 'a' }] })
  w.dispose()
})

test('sync: ids missing from an ok sync are cleared; a non-ok sync keeps them; a leaving source clears its items', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20)], { features: [] })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 2)
  w.set.emit('acme.mail', 'sync', { items: [item('a', 'r1', 30)], state: 'error' })
  await turns(50)
  assert.equal(w.events('cleared').length, 0)
  w.set.emit('acme.mail', 'sync', { items: [item('a', 'r1', 30)], state: 'ok' })
  await until(() => w.events('cleared').length === 1)
  assert.deepEqual(w.events('cleared')[0].keys, [{ source: 'acme.mail', id: 'b' }])
  w.set.remove('acme.mail')
  await until(() => w.events('cleared').length === 2)
  assert.deepEqual(w.events('cleared')[1].keys, [{ source: 'acme.mail', id: 'a' }])
  assert.deepEqual(await w.annotate.snapshot(), { annotations: [] })
  w.dispose()
})

test('content: with the feature, content(id) is read and its parts sent; without it, title plus preview', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)])
  const chat = fakeSource('acme.chat', [item('b', 'r1', 20)], { features: [] })
  const w = makeWindow({ sources: [mail, chat] })
  await w.collect()
  await until(() => w.annotations().length === 2)
  assert.deepEqual(mail.contentCalls, ['a'])
  assert.deepEqual(chat.contentCalls, [])
  assert.equal(userText(w.fm.requests[0]), 'Title: Title a\n\n[Dana]\nFull text of a')
  assert.equal(userText(w.fm.requests[1]), 'Title: Title b\n\nPreview: Preview of b')
  const cached = w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a'))
  assert.equal(cached.basis, 'content')
  w.dispose()
})

test('content: a null or wrong-rev answer is retried at 1, 5 and 30 minutes, then title plus preview', async () => {
  let answers = 0
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => (++answers === 1 ? { rev: 'r0', parts: [{ text: 'old' }] } : null) })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => mail.contentCalls.length === 1)
  for (const [i, ms] of RETRY_MS.entries()) {
    await w.clock.advance(ms - 1)
    assert.equal(mail.contentCalls.length, i + 1, `not before ${ms} ms`)
    await w.clock.advance(1)
    await until(() => mail.contentCalls.length === i + 2, `retry ${i + 1}`)
  }
  await until(() => w.annotations().length === 1, 'the preview line')
  assert.equal(userText(w.fm.requests[0]), 'Title: Title a\n\nPreview: Preview of a')
  const cached = w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a'))
  assert.equal(cached.basis, 'preview')
  assert.equal(cached.fallback, true)
  w.dispose()
})

test('content: nothing to read but a picture makes a content line (the model saw the picture), cleared when sharing stops', async () => {
  const GIF = Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64'))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => ({ rev: 'r1', parts: [], images: [{ mime: 'image/gif', bytes: GIF }] }) })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  const body = w.fm.requests[0].messages[1].content
  assert.equal(body[0].text, 'Title: Title a\n\nPreview: Preview of a')
  assert.equal(body[1].type, 'image_url')
  const cached = w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a'))
  assert.equal(cached.basis, 'content')
  assert.equal(cached.fallback, undefined)
  mail.features = []
  w.set.emit('acme.mail', 'sync', { items: mail.items, state: 'ok' })
  await until(() => w.events('cleared').length === 1, 'the picture line cleared')
  await until(() => w.annotations().length === 2, 'the preview line')
  assert.equal(typeof w.fm.requests[1].messages[1].content, 'string', 'no picture once sharing is off')
  w.dispose()
})

test('content: nothing to read and no picture makes the line from title + preview at once, no retry', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => ({ rev: 'r1', parts: [] }) })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  assert.equal(w.fm.requests[0].messages[1].content, 'Title: Title a\n\nPreview: Preview of a')
  const cached = w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a'))
  assert.equal(cached.basis, 'preview')
  assert.equal(cached.fallback, true)
  await w.clock.advance(60 * 60000)
  assert.deepEqual(mail.contentCalls, ['a'])
  assert.equal(w.fm.requests.length, 1)
  assert.equal(JSON.parse((await w.status()).stdout).counters.contentNulls, 0)
  w.dispose()
})

test('paused: Paused while the content call is out sends no request; unpausing asks it', async () => {
  const g = gate()
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => g.p.then(() => ({ rev: 'r1', parts: [{ text: 'hello' }] })) })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => mail.contentCalls.length === 1, 'the content call')
  w.ctx.setPaused(true)
  g.open()
  await turns(100)
  assert.equal(w.fm.requests.length, 0)
  w.ctx.setPaused(false)
  await w.clock.advance(CONTENT_GAP_MS)
  await until(() => w.annotations().length === 1, 'asked after unpausing')
  assert.equal(w.fm.requests.length, 1)
  w.dispose()
})

test('paused: Paused during a request that overflows sends no second, half-text request', async () => {
  const fm = fakeFm()
  const g = gate()
  fm.chat = (b, n) => (n === 0 ? g.p.then(() => REAL.overflow) : lineAnswer('x'))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  w.ctx.setPaused(true)
  g.open()
  await turns(100)
  assert.equal(fm.requests.length, 1)
  w.dispose()
})

test('stale: an answer for an old rev never overwrites the newer rev another window cached meanwhile', async () => {
  const fm = fakeFm()
  const g = gate()
  let n = 0
  fm.chat = () => (n++ === 0 ? g.p.then(() => lineAnswer('old line')) : lineAnswer('asked again'))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  // Another window saw r2 first and cached its line while this window's r1 request was out.
  w.ctx.appStorage.map.set(cacheKey('acme.mail', 'a'), { source: 'acme.mail', id: 'a', rev: 'r2', line: 'new line', labels: [], basis: 'preview', at: 1, v: PROMPT_VERSION })
  w.set.emit('acme.mail', 'item', item('a', 'r2', 40))
  await turns(20)
  g.open()
  await until(() => w.annotations().length === 1)
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).rev, 'r2')
  assert.deepEqual(w.annotations().map((a) => `${a.rev} ${a.line}`), ['r2 new line'])
  assert.equal(fm.requests.length, 1)
  w.dispose()
})

test('stale: an item that moves on while the answer is being written to the cache is not cached either', async () => {
  const fm = fakeFm()
  let n = 0
  let armedRead = false
  fm.chat = () => {
    if (n++ > 0) return { hang: true }
    armedRead = true
    return lineAnswer('old line')
  }
  const appStorage = fakeAppStorage()
  const key = cacheKey('acme.mail', 'a')
  const g = gate()
  let held = false
  const get = appStorage.get
  // The cache's read inside put() (after the answer came) waits until the item has moved on.
  appStorage.get = async (k) => {
    if (armedRead && k === key) {
      armedRead = false
      held = true
      await g.p
    }
    return get(k)
  }
  const w = makeWindow({ fm, appStorage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => held, 'put() reading')
  w.set.emit('acme.mail', 'item', item('a', 'r2', 40))
  await turns(20)
  g.open()
  await until(() => fm.requests.length === 2, 'r2 asked')
  assert.equal(appStorage.map.get(key), undefined)
  w.dispose()
})

// The real fm serve (macOS 27.2.1) never answers a request whose model must write a Cyrillic or Greek sender's
// name under the JSON schema, and stays wedged afterwards: this fake does the same for a Cyrillic or Greek name.
// Like the real model it also shortens a name to one word (it wrote "A" for "Sender A"): here the last word.
const CYR = new RegExp(`[${String.fromCharCode(0x370)}-${String.fromCharCode(0x4ff)}]`)
function namingFm() {
  const fm = fakeFm()
  fm.chat = (body) => {
    const t = userText(body)
    const m = /(?:\nFrom: |\n\[)([^,\]\n]+)/.exec(t)
    const who = m ? m[1].replace(' (you)', '') : 'Someone'
    if (CYR.test(who)) return { hang: true }
    return lineAnswer(`${who.split(' ').pop()} asks you to confirm the deploy.`, true)
  }
  return fm
}

test('names: a Cyrillic sender gets a line with the name as written, even when the model shortens it', async () => {
  const oleg = 'Олег'
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30, { from: { name: oleg } })], { content: () => ({ rev: 'r1', parts: [{ from: 'Дмитрий Орлов', text: 'Can you confirm the deploy?' }] }) })
  const chat = fakeSource('acme.chat', [item('b', 'r1', 20, { from: { name: oleg } })], { features: [] })
  const w = makeWindow({ fm: namingFm(), sources: [mail, chat] })
  await w.collect()
  await until(() => w.annotations().length === 2, 'both lines')
  assert.deepEqual(w.annotations().map((a) => a.line), ['Орлов asks you to confirm the deploy.', `${oleg} asks you to confirm the deploy.`])
  w.dispose()
})

test('timeouts: a timed-out request holds this window\'s requests (no restart of fm serve); two count against the item', async () => {
  const fm = fakeFm()
  fm.chat = (body) => (userText(body).startsWith('Title: Title a') ? { hang: true } : lineAnswer('Fine.'))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20)])
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 1, 'a asked')
  await w.clock.advance(REQUEST_MS)
  // The generation goes on in the system's inference service whatever fm serve does: no kill, and no request for
  // b while the hold lasts (it would only queue behind the busy model).
  await w.clock.advance(HOLD_MS[0] - 1000)
  assert.equal(fm.children[0].exited, false)
  assert.equal(w.processes.spawned.length, 1)
  assert.equal(fm.requests.length, 1)
  assert.match((await w.status(false)).stdout, /requests held \d+ s more/)
  await w.clock.advance(1000)
  await until(() => w.annotations().length === 1, 'b annotated once the hold ended')
  assert.equal(w.annotations()[0].id, 'b')
  // Second timeout on a's content: a's line now comes from title + preview, which also hangs here, twice.
  for (let i = 0; i < 60 && !JSON.parse((await w.status()).stdout).counters.noLine.timeout; i++) await w.clock.advance(10000)
  const st = JSON.parse((await w.status()).stdout)
  assert.equal(st.counters.noLine.timeout, 1, JSON.stringify(st.counters))
  const asked = fm.requests.filter((b) => userText(b).startsWith('Title: Title a'))
  assert.deepEqual(asked.map((b) => (userText(b).includes('Preview: ') ? 'preview' : 'content')), ['content', 'content', 'preview', 'preview'])
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).line, null)
  assert.equal(st.queue, 0)
  assert.equal(w.processes.spawned.length, 1)
  w.dispose()
})

test('timeouts: the hold doubles while requests keep timing out, and an answer resets it', async () => {
  const fm = fakeFm()
  let hang = true
  fm.chat = () => (hang ? { hang: true } : lineAnswer('Fine.'))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20), item('c', 'r1', 10)], { features: [] })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await w.clock.advance(REQUEST_MS)
  assert.equal(JSON.parse((await w.status()).stdout).heldMs, HOLD_MS[0])
  await w.clock.advance(HOLD_MS[0])
  await until(() => fm.requests.length === 2, 'the next request after the hold')
  await w.clock.advance(REQUEST_MS)
  assert.equal(JSON.parse((await w.status()).stdout).heldMs, HOLD_MS[1])
  hang = false
  await w.clock.advance(HOLD_MS[1])
  await until(() => w.annotations().length >= 1, 'an answer')
  // The streak ended with the answer: a later timeout holds for the first step again.
  hang = true
  w.set.emit('acme.mail', 'item', item('d', 'r1', 40))
  await until(() => fm.requests.some((b) => userText(b).startsWith('Title: Title d')), 'd asked')
  await w.clock.advance(REQUEST_MS)
  assert.equal(JSON.parse((await w.status()).stdout).heldMs, HOLD_MS[0])
  w.dispose()
})

test('runaway: an answer at the token cap is never a line; content goes to title + preview at once, then "no line"', async () => {
  const fm = fakeFm()
  const capped = () => {
    const a = lineAnswer('Dana Dana Dana Dana', true)
    a.json.usage.completion_tokens = ANSWER_TOKENS
    return a
  }
  fm.chat = (body) => (userText(body).startsWith('Title: Title a') ? capped() : lineAnswer('Fine.'))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20)])
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(async () => JSON.parse((await w.status()).stdout).counters.noLine.runaway === 1, 'a given up for this rev')
  await w.clock.advance(CONTENT_GAP_MS)
  await until(() => w.annotations().length === 1, 'b annotated')
  // Asked once from content, once from title + preview, never retried as it was (it runs away again at temperature 0).
  await w.clock.advance(RETRY_MS[2] * 2)
  const asked = fm.requests.filter((b) => userText(b).startsWith('Title: Title a'))
  assert.deepEqual(asked.map((b) => (userText(b).includes('Preview: ') ? 'preview' : 'content')), ['content', 'preview'])
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).line, null)
  assert.deepEqual(w.annotations().map((x) => x.id), ['b'])
  const st = JSON.parse((await w.status()).stdout)
  assert.equal(st.lastError.category, 'runaway')
  assert.equal(st.heldMs, 0, 'a runaway is the item\'s, never a hold')
  w.dispose()
})

test('timeouts: a timeout is retried at 1 minute whatever retries came before it', async () => {
  const fm = fakeFm()
  let n = 0
  fm.chat = () => {
    n++
    if (n === 1) return { status: 503, json: {} }
    if (n === 2) return { hang: true }
    return lineAnswer('Fine.')
  }
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await w.clock.advance(RETRY_MS[0])
  await until(() => fm.requests.length === 2, 'the second try')
  await w.clock.advance(REQUEST_MS)
  await w.clock.advance(10000)
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1, 'asked again 1 minute after the timeout', 2000)
  w.dispose()
})

test('timeouts: an item with nothing to read (already title + preview) gets two timeouts, not four', async () => {
  const fm = fakeFm()
  fm.chat = () => ({ hang: true })
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => ({ rev: 'r1', parts: [] }) })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  for (let i = 0; i < 4; i++) {
    await w.clock.advance(REQUEST_MS)
    await w.clock.advance(10000)
    await w.clock.advance(RETRY_MS[0])
  }
  assert.equal(fm.requests.length, 2)
  assert.equal(JSON.parse((await w.status()).stdout).counters.noLine.timeout, 1)
  w.dispose()
})

test('dates: a preview request carries no date (the item\'s time is only for the guard)', async () => {
  const fm = fakeFm()
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  assert.equal(userText(fm.requests[0]), 'Title: Title a\n\nPreview: Preview of a')
  w.dispose()
})

test('dates: a "tomorrow" in the model\'s line is shown and cached as the real date', async () => {
  const fm = fakeFm()
  fm.chat = () => lineAnswer('Dana needs the report by tomorrow.')
  const time = Date.UTC(2026, 10, 30, 11, 5)
  const mail = fakeSource('acme.mail', [item('a', 'r1', time)], { content: () => ({ rev: 'r1', parts: [{ from: 'Dana', time, text: 'Report by tomorrow?' }] }) })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  const line = w.annotations()[0].line
  assert.match(line, /^Dana needs the report by (Mon|Tue|Wed) (30 Nov|1 Dec)\.$/)
  assert.doesNotMatch(line, /tomorrow/)
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).line, line)
  w.dispose()
})

test('dates: an item whose content is empty is asked from title + preview and still gets the real date', async () => {
  const fm = fakeFm()
  fm.chat = () => lineAnswer('Dana needs the report by tomorrow.')
  const time = Date.UTC(2026, 10, 30, 11, 5)
  const mail = fakeSource('acme.mail', [item('a', 'r1', time)], { content: () => ({ rev: 'r1', parts: [] }) })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  assert.match(userText(fm.requests[0]), /\nPreview: /)
  assert.doesNotMatch(w.annotations()[0].line, /tomorrow/)
  assert.doesNotMatch(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).line, /tomorrow/)
  w.dispose()
})

test('cache: a line an older prompt made is asked again once, then served from the cache', async () => {
  const fm = fakeFm()
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  w.ctx.appStorage.map.set(cacheKey('acme.mail', 'a'), { source: 'acme.mail', id: 'a', rev: 'r1', line: 'Dana needs it by tomorrow.', labels: [], basis: 'preview', at: 1 })
  await w.collect()
  await until(() => w.annotations().length === 1)
  assert.equal(fm.requests.length, 1)
  assert.notEqual(w.annotations()[0].line, 'Dana needs it by tomorrow.')
  assert.ok(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).v >= 2)
  w.dispose()
})

test('unload: when the host has already dropped FM\'s declarations, a refused providers() changes nothing and nothing is emitted', async () => {
  const w = makeWindow({ sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  await turns(50)
  const before = w.ctx.lines.length
  let emits = 0
  w.set.providers = () => {
    throw new Error('plugin bronos.fm does not declare service "inbox-feed" in services.uses')
  }
  w.ctx.services.emit = () => {
    emits++
    throw new Error('plugin bronos.fm does not declare service "inbox-annotate" in services.provides')
  }
  w.set.remove('nobody')
  await turns(50)
  assert.equal(emits, 0, 'no cleared for items that did not go')
  assert.ok(w.ctx.lines.length - before <= 1, w.ctx.lines.slice(before).join(' | '))
  assert.doesNotMatch(w.ctx.lines.join('\n'), /does not declare/)
  w.dispose()
})

test("answer: an answer over 1 MiB is the item's fault (retried at 1 minute), not the server's", async () => {
  const fm = fakeFm()
  let n = 0
  fm.chat = () => (n++ === 0 ? lineAnswer('x'.repeat(1100 * 1024)) : lineAnswer('Dana asks.'))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await until(async () => JSON.parse((await w.status()).stdout).lastError !== null, 'the error')
  await turns(100)
  assert.equal(w.fmw.serve.status().state, 'ready')
  assert.equal(JSON.parse((await w.status()).stdout).lastError.category, 'tooBig')
  assert.equal(fm.requests.length, 1)
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1, 'the retry')
  w.dispose()
})

test('lines: invisible and direction characters are taken out of a line before it is emitted, cached or read back', async () => {
  const odd = String.fromCharCode(0x202e) + 'Dana' + String.fromCharCode(0x200b) + ' asks' + String.fromCharCode(0x2066) + '.'
  const fm = fakeFm()
  fm.chat = () => lineAnswer(odd)
  const appStorage = fakeAppStorage()
  // A line cached by an older FM, still carrying them.
  appStorage.map.set(cacheKey('acme.mail', 'b'), { source: 'acme.mail', id: 'b', rev: 'r1', line: odd, labels: [], basis: 'preview', at: 1, v: PROMPT_VERSION })
  const w = makeWindow({ fm, appStorage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20)], { features: [] })] })
  await w.collect()
  await until(() => w.annotations().length === 2)
  assert.deepEqual(w.annotations().map((a) => a.line), ['Dana asks.', 'Dana asks.'])
  assert.equal(appStorage.map.get(cacheKey('acme.mail', 'a')).line, 'Dana asks.')
  assert.equal(fm.requests.length, 1)
  w.dispose()
})

test('content: three nulls in a row back the source off 5 minutes, never a tight loop', async () => {
  const items = Array.from({ length: 5 }, (_, i) => item(`i${i}`, 'r1', 100 - i))
  const mail = fakeSource('acme.mail', items, { content: () => null })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  for (let i = 1; i < 3; i++) {
    await until(() => mail.contentCalls.length === i)
    await w.clock.advance(CONTENT_GAP_MS)
  }
  await until(() => mail.contentCalls.length === 3)
  await turns(200)
  // The backoff starts at the third null; the first items' 1-minute retries fall inside it, so nothing more is
  // asked of the source until it ends.
  await w.clock.advance(SOURCE_BACKOFF_MS - 1)
  assert.equal(mail.contentCalls.length, 3)
  await w.clock.advance(1)
  await until(() => mail.contentCalls.length > 3, 'asked again after the backoff')
  assert.equal(w.fm.requests.length, 0)
  w.dispose()
})

test('content: calls to one source are spaced 2 s apart, so a 30-a-minute source never answers null', async () => {
  const items = Array.from({ length: 70 }, (_, i) => item(`i${i}`, 'r1', 1000 - i))
  let w
  const calls = []
  const mail = fakeSource('acme.mail', items, {
    content: (id) => {
      const now = w.clock.now()
      calls.push(now)
      // The sources' limiter: 30 calls in any 60 s, no queue; past that, null.
      if (calls.filter((t) => t > now - 60000).length > 30) return null
      return { rev: 'r1', parts: [{ from: 'Dana', text: `Full text of ${id}` }] }
    },
  })
  const chat = fakeSource('acme.chat', [item('c1', 'r1', 1), item('c2', 'r1', 2)], { features: [] })
  w = makeWindow({ sources: [mail, chat] })
  await w.collect()
  // Preview items of another source do not wait behind the spacing.
  await until(() => w.annotations().filter((a) => a.source === 'acme.chat').length === 2, 'chat lines')
  for (let i = 0; i < 80 && w.annotations().length < 72; i++) {
    await w.clock.advance(CONTENT_GAP_MS)
    await turns(20)
  }
  assert.equal(w.annotations().length, 72)
  const st = JSON.parse((await w.status()).stdout)
  assert.equal(st.counters.contentNulls, 0)
  assert.equal(st.counters.lines.content, 70)
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i] - calls[i - 1] >= CONTENT_GAP_MS)
})

test('answer: a guardrail is "no line" for that rev, cached, never asked again (this window or another)', async () => {
  const fm = fakeFm()
  fm.chat = () => REAL.guardrail
  const storage = fakeAppStorage()
  const mail = () => fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })
  const w = makeWindow({ fm, appStorage: storage, sources: [mail()] })
  await w.collect()
  await until(() => storage.map.has(cacheKey('acme.mail', 'a')))
  assert.equal(storage.map.get(cacheKey('acme.mail', 'a')).line, null)
  w.set.emit('acme.mail', 'item', item('a', 'r1', 31))
  await w.clock.advance(60 * 60000)
  assert.equal(fm.requests.length, 1)
  assert.equal(w.annotations().length, 0)
  const w2 = makeWindow({ appStorage: storage, sources: [mail()] })
  await w2.collect()
  await turns(200)
  assert.equal(w2.fm.requests.length, 0)
  assert.equal(JSON.parse((await w.status()).stdout).counters.noLine.guardrail, 1)
  w.dispose()
  w2.dispose()
})

test('answer: an overflow is asked once more with half the text, then "no line"', async () => {
  const fm = fakeFm()
  fm.chat = () => REAL.overflow
  const long = Array.from({ length: 30 }, (_, i) => ({ from: `P${i}`, text: 'z'.repeat(1000) }))
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { content: () => ({ rev: 'r1', parts: long }) })
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 2)
  await turns(100)
  assert.ok(userText(fm.requests[1]).length < userText(fm.requests[0]).length * 0.6)
  await w.clock.advance(60 * 60000)
  assert.equal(fm.requests.length, 2)
  const st = JSON.parse((await w.status()).stdout)
  assert.equal(st.counters.noLine.overflow, 1)
  assert.equal(st.counters.overflowRetries, 1)
  w.dispose()
})

test('answer: an unknown 500 or a 400 is retried later, never cached as "no line"; the last error is ours', async () => {
  const fm = fakeFm()
  let n = 0
  fm.chat = () => (++n === 1 ? { status: 500, json: { error: { type: 'server_error', message: 'Item text could leak here' } } } : lineAnswer('fine'))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await turns(50)
  assert.equal(w.ctx.appStorage.map.has(cacheKey('acme.mail', 'a')), false)
  const st = (await w.status(false)).stdout
  assert.match(st, /last error: http 500 at /)
  assert.doesNotMatch(st, /leak/)
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1)
  w.dispose()
})

test('slowness: a request with no answer in 60 s is given up and retried', async () => {
  const fm = fakeFm()
  let n = 0
  fm.chat = () => (++n === 1 ? { hang: true } : lineAnswer('fine'))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await w.clock.advance(REQUEST_MS)
  assert.match((await w.status(false)).stdout, /last error: timeout/)
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1)
  w.dispose()
})

test('socket: a request cut on the socket twice while /health answers is retried with the backoff, not in a loop', async () => {
  const fm = fakeFm()
  let n = 0
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  fm.chat = () => {
    n++
    if (n <= 2) {
      // Cut the connection: the plugin sees a socket error, the health check still answers.
      return { cut: true }
    }
    return lineAnswer('fine')
  }
  await w.collect()
  await until(() => n === 2, 'two cut requests')
  await turns(200)
  assert.equal(n, 2, 'no third request before the backoff')
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1)
  w.dispose()
})

test('armed: after a reload with no second snapshot() call, FM starts, syncs its set and annotates', async () => {
  const appStorage = fakeAppStorage()
  const storage = fakeAppStorage()
  const items = [item('a', 'r1', 30)]
  const w1 = makeWindow({ appStorage, storage, sources: [fakeSource('acme.mail', items, { features: [] })] })
  await w1.collect()
  await until(() => w1.annotations().length === 1)
  assert.equal(storage.map.get('armed'), 3)
  w1.dispose()
  // The reloaded instance: same project storage, same cache, and nobody calls snapshot().
  const mail = fakeSource('acme.mail', items, { features: [] })
  const w2 = makeWindow({ appStorage, storage, sources: [mail] })
  await w2.waitReady()
  await until(() => w2.events('sync').length === 1, 'the full sync')
  assert.deepEqual(w2.events('sync')[0].annotations.map((a) => a.id), ['a'])
  assert.equal(w2.fm.requests.length, 0, 'from the cache')
  mail.items.push(item('b', 'r1', 40))
  w2.set.emit('acme.mail', 'item', item('b', 'r1', 40))
  await until(() => w2.annotations().length === 1, 'a new item annotated')
  // A project where no collector ever asked stays idle.
  const w3 = makeWindow({ appStorage, sources: [fakeSource('acme.mail', items, { features: [] })] })
  await turns(200)
  assert.equal(w3.processes.spawned.length, 0)
  assert.equal(w3.events('sync').length, 0)
})

test('armed: each start without a snapshot() call uses one of 3 lives; then FM stays idle (Inbox is gone)', async () => {
  const storage = fakeAppStorage()
  storage.map.set('armed', 3)
  for (const left of [2, 1, 0]) {
    const w = makeWindow({ storage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
    await w.waitReady()
    await until(() => w.annotations().length === 1, 'annotated while armed')
    assert.equal(storage.map.get('armed'), left)
    w.dispose()
  }
  const idle = makeWindow({ storage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await turns(200)
  assert.equal(idle.processes.spawned.length, 0, 'no lives left: no child, no content reads')
  assert.equal(storage.map.get('armed'), 0)
  // A collector asking again gives the 3 lives back.
  await idle.collect()
  assert.equal(storage.map.get('armed'), 3)
  idle.dispose()
})

test('armed: a snapshot() that comes before the stored count is read keeps the 3 lives; the old true counts as armed', async () => {
  const storage = fakeAppStorage()
  storage.map.set('armed', 1)
  const w = makeWindow({ storage, sources: [] })
  // No await before it: the activation's read of the count is still out.
  const snap = w.annotate.snapshot()
  await snap
  await turns(50)
  assert.equal(storage.map.get('armed'), 3)
  w.dispose()
  const legacy = fakeAppStorage()
  legacy.map.set('armed', true)
  const w2 = makeWindow({ storage: legacy, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w2.waitReady()
  await until(() => w2.annotations().length === 1, 'annotated')
  assert.equal(legacy.map.get('armed'), 2)
  w2.dispose()
})

test('stale: an answer for a rev that moved on during the request is neither cached nor emitted', async () => {
  const fm = fakeFm()
  const g = gate()
  const g2 = gate()
  let n = 0
  fm.chat = () => (n++ === 0 ? g.p.then(() => lineAnswer('old line')) : g2.p.then(() => lineAnswer('new line')))
  const w = makeWindow({ fm, sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  w.set.emit('acme.mail', 'item', item('a', 'r2', 40))
  await turns(20)
  g.open()
  await until(() => fm.requests.length === 2, 'r2 asked')
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')), undefined, 'the r1 answer is not cached')
  g2.open()
  await until(() => w.annotations().length === 1)
  assert.deepEqual(w.annotations().map((a) => `${a.rev} ${a.line}`), ['r2 new line'])
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).rev, 'r2')
  w.dispose()
})

test('cache: a window started later asks nothing for cached revs; snapshot holds only its own feed items', async () => {
  const storage = fakeAppStorage()
  const w1 = makeWindow({ appStorage: storage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30), item('b', 'r1', 20)], { features: [] })] })
  await w1.collect()
  await until(() => w1.annotations().length === 2)
  // Another project's window: one item in common, one of its own.
  const w2 = makeWindow({ appStorage: storage, sources: [fakeSource('acme.mail', [item('a', 'r1', 30), item('z', 'r1', 5)], { features: [] })] })
  await w2.collect()
  await until(() => w2.annotations().length === 2)
  assert.equal(w2.fm.requests.length, 1, 'only z is asked')
  assert.deepEqual((await w2.annotate.snapshot()).annotations.map((a) => a.id).sort(), ['a', 'z'])
  assert.equal(JSON.parse((await w2.status()).stdout).counters.cacheHits, 1)
  w1.dispose()
  w2.dispose()
})

test('cache: two windows started together ask no item twice (claims)', async () => {
  const storage = fakeAppStorage()
  const clock = fakeClock()
  const items = Array.from({ length: 6 }, (_, i) => item(`i${i}`, 'r1', 100 - i))
  const mk = () => makeWindow({ clock, appStorage: storage, sources: [fakeSource('acme.mail', items, { features: [] })] })
  const w1 = mk()
  const w2 = mk()
  await Promise.all([w1.collect(), w2.collect()])
  for (let i = 0; i < 10 && (w1.annotations().length < 6 || w2.annotations().length < 6); i++) {
    await until(() => w1.annotations().length === 6 && w2.annotations().length === 6, 'both windows', 3000).catch(() => {})
    await clock.advance(15000)
  }
  assert.equal(w1.annotations().length, 6)
  assert.equal(w2.annotations().length, 6)
  const asked = [...titled(w1.fm), ...titled(w2.fm)].sort()
  assert.deepEqual(asked, items.map((i) => i.title).sort(), 'each item asked once in all')
  assert.equal([...storage.map.keys()].filter((k) => k.startsWith('cl:')).length, 0, 'claims released')
  w1.dispose()
  w2.dispose()
})

test('paused: a sync with nothing, no requests; unpaused, the lines again and the queue resumes', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  w.ctx.setPaused(true)
  assert.deepEqual(w.events('sync').at(-1), { annotations: [] })
  assert.deepEqual(await w.annotate.snapshot(), { annotations: [] })
  w.set.emit('acme.mail', 'item', item('b', 'r1', 40))
  await turns(100)
  await w.clock.advance(60 * 60000)
  assert.equal(w.fm.requests.length, 1)
  w.ctx.setPaused(false)
  assert.deepEqual(w.events('sync').at(-1).annotations.map((a) => a.id), ['a'])
  await until(() => w.annotations().length === 2)
  assert.equal(w.annotations()[1].id, 'b')
  w.dispose()
})

test('share setting: content lines are cleared when the source stops sharing and redone from the preview; a preview line is redone once it shares', async () => {
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30)])
  const w = makeWindow({ sources: [mail] })
  await w.collect()
  await until(() => w.annotations().length === 1)
  mail.features = []
  w.set.emit('acme.mail', 'sync', { items: mail.items, state: 'ok' })
  await until(() => w.events('cleared').length === 1, 'cleared')
  await until(() => w.annotations().length === 2, 'the preview line')
  assert.equal(userText(w.fm.requests[1]), 'Title: Title a\n\nPreview: Preview of a')
  assert.equal(w.ctx.appStorage.map.get(cacheKey('acme.mail', 'a')).basis, 'preview')
  mail.features = ['content']
  w.set.emit('acme.mail', 'sync', { items: mail.items, state: 'ok' })
  await w.clock.advance(CONTENT_GAP_MS)
  await until(() => w.annotations().length === 3, 'the content line again')
  assert.equal(w.events('cleared').length, 1, 'the preview line stays until the content one comes')
  assert.deepEqual(mail.contentCalls, ['a', 'a'])
  w.dispose()
})

test('logs: no text from outside FM: a source that throws, the /health reason, a chat error body', async () => {
  const MARK = 'OUTSIDE-TEXT-9'
  const thrower = () => async () => {
    throw new Error(`${MARK} in a message`)
  }
  const a = fakeSource('a.describe', [item('a', 'r1', 30)])
  a.handle.describe = thrower()
  const b = fakeSource('b.snapshot')
  b.handle.snapshot = thrower()
  const c = fakeSource('c.features', [item('c', 'r1', 20)])
  let n = 0
  const cFeatures = c.handle.features
  c.handle.features = async () => (n++ === 0 ? cFeatures() : thrower()())
  const d = fakeSource('d.content', [item('d', 'r1', 10)], { content: () => Promise.reject(new Error(MARK)) })
  const fm = fakeFm()
  let healthy = false
  fm.health = () => (healthy ? REAL.health : { status: 200, json: { models: [{ name: 'system', available: false, reason: MARK }] } })
  fm.chat = () => ({ status: 500, json: { error: { message: MARK } } })
  const w = makeWindow({ fm, sources: [a, b, c, d] })
  await w.annotate.snapshot()
  await until(() => w.fmw.serve.status().state === 'notReady')
  healthy = true
  await w.waitReady()
  w.set.emit('c.features', 'sync', { items: c.items, state: 'ok' })
  await until(() => fm.requests.length >= 1, 'a request')
  await w.clock.advance(RETRY_MS[0] + CONTENT_GAP_MS)
  await turns(50)
  assert.ok(w.ctx.lines.length >= 4, w.ctx.lines.join(' | '))
  assert.doesNotMatch([...w.ctx.lines, JSON.stringify(w.fmw.sources.list())].join('\n'), /OUTSIDE-TEXT/)
  w.dispose()
})

test('logs: a collector that throws when FM emits leaves no text of its own in the log', async () => {
  const w = makeWindow({ sources: [fakeSource('acme.mail', [item('a', 'r1', 30)], { features: [] })] })
  w.ctx.services.emit = () => {
    const e = new Error('COLLECTOR-TEXT-5 from a listener')
    e.name = 'COLLECTOR-TEXT-6'
    throw e
  }
  await w.collect()
  await until(() => w.fm.requests.length === 1)
  await turns(50)
  assert.ok(w.ctx.lines.some((l) => l.startsWith('emit annotation')), w.ctx.lines.join(' | '))
  assert.doesNotMatch(w.ctx.lines.join('\n'), /COLLECTOR-TEXT/)
  w.dispose()
})

test('logs: counts and states only, never item text or a line', async () => {
  const secret = 'Quarterly numbers SECRET-42'
  const mail = fakeSource('acme.mail', [item('a', 'r1', 30, { title: secret, preview: secret })], { content: () => ({ rev: 'r1', parts: [{ text: secret }] }) })
  const fm = fakeFm()
  let n = 0
  fm.chat = () => (++n === 1 ? { status: 500, json: { error: { message: secret } } } : lineAnswer(`${secret} line`))
  const w = makeWindow({ fm, sources: [mail] })
  await w.collect()
  await until(() => fm.requests.length === 1)
  await w.clock.advance(RETRY_MS[0])
  await until(() => w.annotations().length === 1)
  await w.clock.advance(1)
  const all = [...w.ctx.lines, (await w.status(false)).stdout, (await w.status()).stdout].join('\n')
  assert.doesNotMatch(all, /SECRET-42/)
  w.dispose()
})
