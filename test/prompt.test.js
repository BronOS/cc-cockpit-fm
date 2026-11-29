'use strict'
// The request body, the cut and the answer (task 02 rules 6 and 7; spec review A3, A4, A5, A7, A8, A9).

const test = require('node:test')
const assert = require('node:assert/strict')
const p = require('../dist/lib/prompt')
const { contentOf, CONTENT_CAPS } = require('../dist/lib/content')
const { lineAnswer, REAL } = require('./helpers')

const userText = (body) => {
  const c = body.messages[1].content
  return typeof c === 'string' ? c : c.find((x) => x.type === 'text').text
}
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0])
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50])

test('request: model system, stream false, temperature 0, the json_schema format, the instructions as the system message', () => {
  for (const input of [{ title: 'T', preview: 'p' }, { title: 'T', parts: [{ text: 'hi' }] }]) {
    const b = p.requestBody(input)
    assert.equal(b.model, 'system')
    assert.equal(b.stream, false)
    assert.equal(b.temperature, 0)
    assert.deepEqual(b.response_format, { type: 'json_schema', json_schema: { name: 'annotation', schema: p.SCHEMA } })
    assert.deepEqual(Object.keys(p.SCHEMA.properties), ['line', 'needsReply'])
    assert.deepEqual(b.messages[0], { role: 'system', content: p.INSTRUCTIONS })
  }
})

test('request: without content, title plus preview, and the item\'s sender when it has one', () => {
  assert.equal(userText(p.requestBody({ title: 'Deploy', preview: 'Can you confirm Friday?' })), 'Title: Deploy\n\nPreview: Can you confirm Friday?')
  assert.equal(userText(p.requestBody({ title: 'Deploy', from: 'Dana', preview: 'Can you confirm Friday?' })), 'Title: Deploy\n\nFrom: Dana\nPreview: Can you confirm Friday?')
})

test('request: the title is prepended to content (A8) and the reader\'s own messages are marked (you) (A7)', () => {
  const t = userText(p.requestBody({ title: 'Deploy', parts: [{ from: 'Dana', time: Date.UTC(2026, 10, 29, 9, 5), text: 'Confirm?' }, { self: true, text: 'Yes, Friday.' }] }))
  assert.match(t, /^Title: Deploy\n\n\[Dana, 2026-11-29 09:05 UTC\]\nConfirm\?\n\n\[the reader \(you\)\]\nYes, Friday\.$/)
})

test('request: pictures reach the body as data URLs in image_url parts', () => {
  const c = contentOf({ rev: 'r', parts: [{ text: 'see the screenshot' }], images: [{ mime: 'image/png', bytes: PNG }, { mime: 'image/jpeg', bytes: JPEG }] }, 'r')
  const b = p.requestBody({ title: 'T', parts: c.parts, images: c.images })
  const parts = b.messages[1].content
  assert.equal(parts[0].type, 'text')
  assert.deepEqual(parts.slice(1), [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}` } },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}` } },
  ])
})

test('cut: the newest part whole, the first part\'s start, earlier parts backwards, the left-out ones said', () => {
  const parts = [{ from: 'A', text: 'O'.repeat(9000) }, ...Array.from({ length: 12 }, (_, i) => ({ from: `M${i}`, text: `m${i} ${'x'.repeat(1400)}` })), { from: 'Z', text: `newest ${'n'.repeat(3000)}` }]
  const budget = p.textBudget(0, 'T')
  const t = p.cutParts(parts, budget)
  assert.ok(t.length <= budget + 40, `${t.length} > ${budget}`)
  assert.ok(t.startsWith('[A]\nOOO'))
  assert.ok(t.indexOf('O'.repeat(Math.floor(budget / 4))) === -1, 'the first part is cut to a quarter')
  assert.ok(t.endsWith(`[Z]\nnewest ${'n'.repeat(3000)}`), 'the newest part is whole')
  assert.match(t, /\((\d+) earlier messages left out\)/)
  const kept = [...t.matchAll(/\[M(\d+)\]/g)].map((m) => Number(m[1]))
  assert.ok(kept.length > 0 && kept.every((n, i) => i === 0 || n === kept[i - 1] + 1), 'a run of the newest middle parts')
  assert.equal(kept[kept.length - 1], 11)
})

test('cut: one part alone over the budget is cut at its end', () => {
  const t = p.cutParts([{ text: `start ${'y'.repeat(40000)}` }], 1000)
  assert.equal(t.length, 1000)
  assert.ok(t.startsWith('[someone]\nstart '))
  assert.ok(t.endsWith('…'))
})

test('budget: 12,000 characters less the instructions, the schema, the title and 400 per picture (A4)', () => {
  const fixed = p.INSTRUCTIONS.length + JSON.stringify(p.SCHEMA).length
  assert.equal(p.textBudget(0, ''), 12000 - fixed)
  assert.equal(p.textBudget(4, 'abc'), 12000 - fixed - 3 - 1600)
  assert.equal(p.textBudget(0, '', 0.5), Math.floor((12000 - fixed) / 2))
})

// Measured characters a token (2026-11-29): Russian 3.1-3.2, URLs and hex 1.7. At the worst ratio the whole prompt
// must still leave room in the model's 8,192 tokens for the answer.
function promptTokens(body, charsPerToken) {
  const text = body.messages[0].content.length + userText(body).length + JSON.stringify(body.response_format).length
  return Math.ceil(text / charsPerToken)
}

test('budget: a long Russian thread fits the context at 3.1 characters a token', () => {
  const ru = 'Привет, Олег! Подтверди, пожалуйста, развёртывание на стейджинге в пятницу и новые ключи доступа. '
  const parts = Array.from({ length: 40 }, (_, i) => ({ from: `Дана ${i}`, text: ru.repeat(20) }))
  const b = p.requestBody({ title: 'Развёртывание', parts })
  assert.ok(promptTokens(b, 3.1) <= 6000, String(promptTokens(b, 3.1)))
})

test('budget: a link-heavy mail fits the context at 1.7 characters a token', () => {
  const links = Array.from({ length: 2000 }, (_, i) => `https://click.example.com/t/${(i * 2654435761 >>> 0).toString(16)}?u=${(i * 40503 >>> 0).toString(16)}`).join(' ')
  const b = p.requestBody({ title: 'Your weekly digest', parts: [{ from: 'News', text: links }] })
  assert.ok(promptTokens(b, 1.7) <= 8192 - 400, String(promptTokens(b, 1.7)))
})

test('answer: a line, cut to 200 characters and one line; needsReply adds the needs-reply label', () => {
  assert.deepEqual(p.answerOf(200, lineAnswer('Dana asks you to confirm.', true).json), { kind: 'line', line: 'Dana asks you to confirm.', labels: ['needs-reply'] })
  const long = p.answerOf(200, lineAnswer(`a\nb ${'w '.repeat(300)}`).json)
  assert.equal(long.line.length, 200)
  assert.ok(!long.line.includes('\n'))
  assert.deepEqual(long.labels, [])
})

test('answer: the real overflow and guardrail bodies (A5), told apart by message only', () => {
  assert.deepEqual(p.answerOf(REAL.overflow.status, REAL.overflow.json), { kind: 'overflow' })
  assert.deepEqual(p.answerOf(REAL.guardrail.status, REAL.guardrail.json), { kind: 'noLine', why: 'guardrail' })
  assert.deepEqual(p.answerOf(500, { error: { type: 'server_error', code: '500', message: 'Something else went wrong.' } }), { kind: 'retry', code: 500 })
  assert.deepEqual(p.answerOf(REAL.badModel.status, REAL.badModel.json), { kind: 'retry', code: 400 })
  for (const [k, v] of Object.entries(p.ERROR_TEXTS)) assert.ok(REAL[k].json.error.message.includes(v), k)
})

test('answer: refusal, content filter, empty, unparseable and junk are "no line"', () => {
  const choice = (message, finish = 'stop') => ({ choices: [{ finish_reason: finish, message }] })
  assert.equal(p.answerOf(200, choice({ refusal: 'I cannot help with that.', content: null })).why, 'refusal')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: '{"line":"x","needsReply":false}' }, 'content_filter')).why, 'filter')
  assert.equal(p.answerOf(200, lineAnswer('   ').json).why, 'empty')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: 'not json' })).why, 'bad')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: '[1]' })).why, 'bad')
  assert.equal(p.answerOf(200, null).why, 'bad')
  assert.equal(p.answerOf(200, { choices: 'x' }).why, 'bad')
})

test('content: a hostile answer is cut or refused (wrong rev, oversize text, 9 pictures, bad mime and magic)', () => {
  assert.deepEqual(contentOf({ rev: 'r2', parts: [{ text: 'x' }] }, 'r1'), { ok: false, why: 'rev' })
  // The rev compares as the feed check read it: whitespace folded, cut at 100.
  const longRev = `r ${'9'.repeat(200)}`
  const queued = `r ${'9'.repeat(97)}…`
  assert.equal(contentOf({ rev: `  ${longRev}\n`, parts: [{ text: 'x' }] }, queued).ok, true)
  assert.deepEqual(contentOf(null, 'r1'), { ok: false, why: 'null' })
  assert.deepEqual(contentOf('junk', 'r1'), { ok: false, why: 'shape' })
  assert.deepEqual(contentOf({ rev: 'r1', parts: 'x' }, 'r1'), { ok: false, why: 'shape' })
  assert.deepEqual(contentOf({ rev: 'r1', parts: [{ text: '  ' }, { nope: 1 }] }, 'r1'), { ok: false, why: 'empty' })
  // Oversize text: the first part kept, the oldest others dropped, the total at most 50,000.
  const big = contentOf({ rev: 'r1', parts: [{ text: `first ${'a'.repeat(9000)}` }, ...Array.from({ length: 300 }, (_, i) => ({ text: `p${i} ${'b'.repeat(4000)}`, from: 'x'.repeat(500) }))] }, 'r1')
  assert.ok(big.ok)
  assert.ok(big.parts[0].text.startsWith('first '))
  assert.ok(big.parts.reduce((n, x) => n + x.text.length, 0) <= CONTENT_CAPS.text)
  assert.ok(big.parts[big.parts.length - 1].text.startsWith('p299 '))
  assert.equal(big.parts[1].from.length, 120)
  // Pictures: 9 given, bad ones dropped alone, at most 4 kept.
  const pictures = [
    { mime: 'image/png', bytes: JPEG }, // magic does not match
    { mime: 'image/svg+xml', bytes: PNG }, // not one of the four types
    { mime: 'image/png', bytes: 'iVBOR' }, // not bytes
    { mime: 'image/png', bytes: new Uint8Array(CONTENT_CAPS.imageBytes + 1).fill(0x89) }, // over 700 KiB
    { mime: 'image/png', bytes: PNG },
    { mime: 'image/jpeg', bytes: JPEG },
    { mime: 'image/gif', bytes: GIF },
    { mime: 'image/webp', bytes: WEBP },
    { mime: 'image/png', bytes: PNG },
  ]
  const c = contentOf({ rev: 'r1', parts: [{ text: 'hi' }], images: pictures }, 'r1')
  assert.deepEqual(c.images.map((i) => i.mime), ['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
  assert.equal(c.droppedImages, 5)
  assert.equal(c.parts[0].text, 'hi')
})

test('content: a Buffer view on a pool sends its own bytes only (A9)', () => {
  const pool = Buffer.alloc(64, 7)
  PNG.forEach((b, i) => (pool[10 + i] = b))
  const view = pool.subarray(10, 10 + PNG.length)
  const c = contentOf({ rev: 'r', parts: [{ text: 't' }], images: [{ mime: 'image/png', bytes: view }] }, 'r')
  assert.equal(Buffer.from(c.images[0].base64, 'base64').length, PNG.length)
})
