'use strict'
// The request body, the cut and the answer.

// FM counts relative days in the Mac's own time zone: a fixed one here (UTC+3, no daylight saving), before any Date use.
process.env.TZ = 'Europe/Moscow'

const test = require('node:test')
const assert = require('node:assert/strict')
const p = require('../dist/lib/prompt')
const { contentOf, CONTENT_CAPS } = require('../dist/lib/content')
const { lineAnswer, REAL } = require('./helpers')

const userText = (body) => {
  const c = body.messages[1].content
  return typeof c === 'string' ? c : c.find((x) => x.type === 'text').text
}
// Real 1x1 pictures (the PNG, GIF and WebP went through the real fm serve); the JPEG is its two ends around a body.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
const GIF = Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64'))
const WEBP = Uint8Array.from(Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'))
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9])

test('request: model system, stream false, temperature 0, the json_schema format, the instructions as the system message', () => {
  for (const input of [{ title: 'T', preview: 'p' }, { title: 'T', parts: [{ text: 'hi' }] }]) {
    const b = p.requestBody(input)
    assert.equal(b.model, 'system')
    assert.equal(b.stream, false)
    assert.equal(b.temperature, 0)
    assert.deepEqual(b.response_format, { type: 'json_schema', json_schema: { name: 'annotation', schema: p.SCHEMA } })
    assert.deepEqual(Object.keys(p.SCHEMA.properties), ['line', 'needsReply'])
    // The boolean first, the free text last: with line first the model ran away in it on some items (measured).
    assert.deepEqual(p.SCHEMA['x-order'], ['needsReply', 'line'])
    // max_completion_tokens, never max_tokens: fm serve ignores max_tokens (measured).
    assert.equal(b.max_completion_tokens, p.ANSWER_TOKENS)
    assert.equal('max_tokens' in b, false)
    assert.deepEqual(b.messages[0], { role: 'system', content: p.INSTRUCTIONS })
  }
})

test('request: without content, title plus preview, and the item\'s sender when it has one', () => {
  assert.equal(userText(p.requestBody({ title: 'Deploy', preview: 'Can you confirm Friday?' })), 'Title: Deploy\n\nPreview: Can you confirm Friday?')
  assert.equal(userText(p.requestBody({ title: 'Deploy', from: 'Dana', preview: 'Can you confirm Friday?' })), 'Title: Deploy\n\nFrom: Dana\nPreview: Can you confirm Friday?')
})

test('request: the title is prepended to content and the reader\'s own messages are marked (you)', () => {
  const t = userText(p.requestBody({ title: 'Deploy', parts: [{ from: 'Dana', time: Date.UTC(2026, 10, 29, 9, 5), text: 'Confirm?' }, { self: true, text: 'Yes, Friday.' }] }))
  assert.match(t, /^Title: Deploy\n\n\[Dana\]\nConfirm\?\n\n\[the reader \(you\)\]\nYes, Friday\.$/)
})

test('dates: the model sees no date or time (measured, it copied a stamp as a deadline); the times stay for the guard', () => {
  const time = Date.UTC(2026, 10, 29, 21, 30)
  const t = userText(p.requestBody({ title: 'Slides', parts: [{ from: 'Dana', time, text: 'By tomorrow?' }, { self: true, time, text: 'Sure.' }] }))
  assert.equal(t, 'Title: Slides\n\n[Dana]\nBy tomorrow?\n\n[the reader (you)]\nSure.')
  assert.equal(userText(p.requestBody({ title: 'Deploy', from: 'Dana', time, preview: 'Confirm?' })), 'Title: Deploy\n\nFrom: Dana\nPreview: Confirm?')
  assert.doesNotMatch(p.INSTRUCTIONS, /\d{4}|\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/)
  // Last, as measured: placed before "No preamble..." the thread case hung fm serve (2 of 2), at the end it answers.
  assert.match(p.INSTRUCTIONS, /Keep the sender's own words for days and dates, but never write today, tomorrow or yesterday; you may write the weekday or date the message gives\.$/)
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

test('budget: 12,000 characters less the instructions, the schema, the title and 400 per picture', () => {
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

test('answer: the real overflow and guardrail bodies, told apart by message only', () => {
  assert.deepEqual(p.answerOf(REAL.overflow.status, REAL.overflow.json), { kind: 'overflow' })
  assert.deepEqual(p.answerOf(REAL.guardrail.status, REAL.guardrail.json), { kind: 'noLine', why: 'guardrail' })
  assert.deepEqual(p.answerOf(500, { error: { type: 'server_error', code: '500', message: 'Something else went wrong.' } }), { kind: 'retry', code: 500 })
  assert.deepEqual(p.answerOf(REAL.badModel.status, REAL.badModel.json), { kind: 'retry', code: 400 })
  for (const [k, v] of Object.entries(p.ERROR_TEXTS)) assert.ok(REAL[k].json.error.message.includes(v), k)
})

test('answer: refusal, content filter, empty and unreadable message content are "no line"', () => {
  const choice = (message, finish = 'stop') => ({ choices: [{ finish_reason: finish, message }] })
  assert.equal(p.answerOf(200, choice({ refusal: 'I cannot help with that.', content: null })).why, 'refusal')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: '{"line":"x","needsReply":false}' }, 'content_filter')).why, 'filter')
  assert.equal(p.answerOf(200, lineAnswer('   ').json).why, 'empty')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: 'not json' })).why, 'bad')
  assert.equal(p.answerOf(200, choice({ refusal: null, content: '[1]' })).why, 'bad')
})

test('answer: an answer at the token cap, or one without needsReply, is a runaway, never a line', () => {
  const capped = lineAnswer('Dana asks you to confirm.', true).json
  capped.usage.completion_tokens = p.ANSWER_TOKENS
  assert.deepEqual(p.answerOf(200, capped), { kind: 'runaway' })
  // As fm serve answers one: HTTP 200, finish_reason stop, the field after the cut one left out.
  const cut = (content, used) => ({ choices: [{ finish_reason: 'stop', message: { refusal: null, content } }], ...(used ? { usage: { completion_tokens: used } } : {}) })
  assert.deepEqual(p.answerOf(200, cut('{"line":"Dana Dana Dana"}', p.ANSWER_TOKENS)), { kind: 'runaway' })
  // At the cap even when the JSON does not parse: "bad" would be final.
  assert.deepEqual(p.answerOf(200, cut('{"needsReply":true,"line":"Dana Da', p.ANSWER_TOKENS)), { kind: 'runaway' })
  // No usage: needsReply missing or not a boolean is the cap's mark.
  assert.deepEqual(p.answerOf(200, cut('{"line":"Dana asks."}')), { kind: 'runaway' })
  assert.deepEqual(p.answerOf(200, cut('{"line":"Dana asks.","needsReply":"yes"}')), { kind: 'runaway' })
  // Cut while writing the line (measured with a cap of 10): the line is left out, not cut short.
  assert.deepEqual(p.answerOf(200, cut('{"needsReply": true}')), { kind: 'runaway' })
  // Under the cap with both fields: a line.
  assert.equal(p.answerOf(200, cut('{"needsReply":false,"line":"Dana asks."}', p.ANSWER_TOKENS - 1)).kind, 'line')
})

test('answer: a 200 that is not JSON or has no choice or message is a glitch of the server, retried', () => {
  for (const body of [null, {}, { choices: 'x' }, { choices: [] }, { choices: [{ finish_reason: 'stop' }] }, { choices: [{ message: 'x' }] }]) {
    assert.deepEqual(p.answerOf(200, body), { kind: 'retry', code: 200 }, JSON.stringify(body))
  }
})

test('names: a sender name in another non-Latin script (Georgian, Devanagari) goes to the model as a placeholder, and comes back in the line', () => {
  const oleg = String.fromCharCode(0x10d2, 0x10d8, 0x10dd, 0x10e0, 0x10d2, 0x10d8) // Georgian
  const nikos = String.fromCharCode(0x930, 0x93e, 0x939, 0x941, 0x932) // Devanagari
  const input = { title: 'Deploy', parts: [{ from: oleg, text: 'Can you confirm?' }, { from: 'José Müller', text: 'Yes' }, { from: nikos, self: true, text: 'And me?' }] }
  const text = userText(p.requestBody(input))
  assert.ok(!text.includes(oleg) && !text.includes(nikos), text)
  assert.match(text, /\[Sender A\]/)
  assert.match(text, /\[José Müller/)
  assert.match(text, /\[Sender B \(you\)/)
  assert.equal(p.restoreNames('Sender A asks if the deploy is confirmed; Sender B waits.', input), `${oleg} asks if the deploy is confirmed; ${nikos} waits.`)
  const preview = { title: 'Deploy', preview: 'Can you confirm?', from: oleg }
  assert.match(userText(p.requestBody(preview)), /^Title: Deploy\n\nFrom: Sender A\n/)
  assert.equal(p.restoreNames('Sender A asks.', preview), `${oleg} asks.`)
  // Latin names (accents too) and lines without a placeholder are left alone.
  assert.equal(p.restoreNames('José asks.', input), 'José asks.')
})

test('names: placeholders never collide with text or names in the item, and come back whole and in one pass', () => {
  const oleg = String.fromCharCode(0x10d2, 0x10d8, 0x10dd, 0x10e0, 0x10d2, 0x10d8) // Georgian
  const nikos = String.fromCharCode(0x930, 0x93e, 0x939, 0x941, 0x932) // Devanagari
  // A real sender called "Sender A", and mail text naming "Sender AB" and "Sender B".
  const input = { title: 'Deploy', parts: [{ from: 'Sender A', text: 'ping Sender AB and Sender B' }, { from: oleg, text: 'Yes' }, { from: `Sender D ${nikos}`, text: 'Me too' }, { from: nikos, text: 'And me' }] }
  const names = p.senderNames(input)
  const all = JSON.stringify(input)
  for (const ph of names.values()) assert.ok(!all.includes(ph), `${ph} is in the item`)
  const ph = (real) => names.get(real)
  const line = `Sender A thanks ${ph(oleg)}, ${ph(`Sender D ${nikos}`)} and ${ph(nikos)}; Sender AB is copied.`
  assert.equal(p.restoreNames(line, input), `Sender A thanks ${oleg}, Sender D ${nikos} and ${nikos}; Sender AB is copied.`)
  // Whole tokens only: a placeholder inside a longer word stays as it is.
  assert.equal(p.restoreNames(`${ph(oleg)}X asks`, input), `${ph(oleg)}X asks`)
})

test('names: the line is restored before it is cut, so a name near the end is never left as a cut placeholder', () => {
  const oleg = String.fromCharCode(0x10d2, 0x10d8, 0x10dd, 0x10e0, 0x10d2, 0x10d8) // Georgian
  const input = { title: 'T', parts: [{ from: oleg, text: 'x' }] }
  const ph = p.senderNames(input).get(oleg)
  const a = p.answerOf(200, lineAnswer(`${'w'.repeat(190)} ${ph} asks.`).json, (raw) => p.restoreNames(raw, input))
  assert.equal(a.line, `${'w'.repeat(190)} ${oleg} asks.`.slice(0, 199) + '…')
  assert.ok(a.line.includes(oleg))
})

test('names: the line is cleaned before names are restored (a placeholder split by odd spacing still comes back)', () => {
  const oleg = String.fromCharCode(0x10d2, 0x10d8, 0x10dd, 0x10e0, 0x10d2, 0x10d8) // Georgian
  const input = { title: 'T', parts: [{ from: oleg, text: 'x' }] }
  const ph = p.senderNames(input).get(oleg)
  const [w1, w2] = ph.split(' ')
  const restore = (raw) => p.restoreNames(raw, input)
  for (const odd of [`${w1}  ${w2} asks.`, `${w1}\n${w2} asks.`, `${w1}${String.fromCharCode(0x200b)} ${w2} asks.`]) {
    assert.equal(p.answerOf(200, lineAnswer(odd).json, restore).line, `${oleg} asks.`, JSON.stringify(odd))
  }
})

test('names: an underscore or a combining mark next to a placeholder makes it part of a longer word, left alone', () => {
  const oleg = String.fromCharCode(0x10d2, 0x10d8, 0x10dd, 0x10e0, 0x10d2, 0x10d8) // Georgian
  const input = { title: 'T', parts: [{ from: oleg, text: 'x' }] }
  const ph = p.senderNames(input).get(oleg)
  for (const word of [`${ph}_2`, `_${ph}`, `${ph}${String.fromCharCode(0x301)}`]) assert.equal(p.restoreNames(`${word} asks.`, input), `${word} asks.`)
})

const RU = { oleg: 'Олег', dmitrii: 'Дмитрий', orlov: 'Орлов', nikos: 'Νίκος' }

test('names: Cyrillic and Greek sender names go to the model in Latin letters by a fixed table; the text stays as written', () => {
  assert.equal(p.transliterate('Олег'), 'Oleg')
  assert.equal(p.transliterate('Дмитрий'), 'Dmitrii')
  assert.equal(p.transliterate('Νίκος'), 'Nikos')
  assert.equal(p.transliterate('Щукин'), 'Shchukin')
  assert.equal(p.transliterate('Юлия'), 'Iuliia')
  assert.equal(p.transliterate('ЖУК'), 'ZHUK')
  assert.equal(p.transliterate('Γιώργος'), 'Giorgos')
  assert.equal(p.transliterate('Παπαδόπουλος'), 'Papadopoulos')
  const input = { title: 'Счёт 5512', parts: [{ from: `${RU.dmitrii} ${RU.orlov}`, text: 'Утвердите, пожалуйста, счёт до четверга.' }, { from: RU.nikos, self: true, text: 'OK' }, { from: 'José Müller', text: 'Yes' }] }
  const text = userText(p.requestBody(input))
  assert.match(text, /\[Dmitrii Orlov\]\nУтвердите, пожалуйста, счёт до четверга\./)
  assert.match(text, /\[Nikos \(you\)\]/)
  assert.match(text, /\[José Müller\]/)
  assert.match(text, /^Title: Счёт 5512\n/)
  assert.ok(!text.includes(RU.dmitrii) && !text.includes(RU.nikos), text)
  assert.match(userText(p.requestBody({ title: 'T', preview: 'x', from: RU.oleg })), /\nFrom: Oleg\n/)
})

test('names: the line is restored per word, so a shortened name, a surname or the full name all come back', () => {
  const input = { title: 'T', parts: [{ from: `${RU.dmitrii} ${RU.orlov}`, text: 'x' }, { from: RU.nikos, text: 'y' }] }
  const r = (l) => p.restoreNames(l, input)
  assert.equal(r('Dmitrii needs to approve invoice 5512.'), `${RU.dmitrii} needs to approve invoice 5512.`)
  assert.equal(r('Orlov asks; Dmitrii Orlov waits; Nikos too.'), `${RU.orlov} asks; ${RU.dmitrii} ${RU.orlov} waits; ${RU.nikos} too.`)
  assert.equal(r("Nikos's deploy."), `${RU.nikos}'s deploy.`)
  // Whole words only; a word left over stays readable Latin.
  assert.equal(r('Dmitriiev and Olegs ask.'), 'Dmitriiev and Olegs ask.')
  // Odd spacing inside the full name is cleaned before the restore.
  assert.equal(p.answerOf(200, lineAnswer('Dmitrii\n Orlov asks.').json, r).line, `${RU.dmitrii} ${RU.orlov} asks.`)
})

test('names: a transliterated word that the item already holds in Latin (another person) is not restored alone; the full name still is', () => {
  const input = { title: 'Deploy', parts: [{ from: 'Oleg Smith', text: 'x' }, { from: 'Олег Петров', text: 'y' }] }
  assert.match(userText(p.requestBody(input)), /\[Oleg Petrov\]/)
  const r = (l) => p.restoreNames(l, input)
  assert.equal(r('Oleg asks.'), 'Oleg asks.')
  assert.equal(r('Petrov asks.'), 'Петров asks.')
  assert.equal(r('Oleg Petrov asks Oleg Smith.'), 'Олег Петров asks Oleg Smith.')
  // In any case: the item's "mark" (a word) blocks Марк, a Latin sender "oleg" blocks Олег; a full name still comes back.
  const mark = { title: 'Invoice', parts: [{ from: 'Марк', text: 'Please mark the invoice paid.' }] }
  assert.equal(p.restoreNames('Mark the invoice paid.', mark), 'Mark the invoice paid.')
  const lower = { title: 'T', parts: [{ from: 'oleg', text: 'x' }, { from: 'Олег', text: 'y' }] }
  assert.equal(p.restoreNames('Oleg asks.', lower), 'Oleg asks.')
  const full = { title: 'Invoice', parts: [{ from: 'Марк Соколов', text: 'Please mark the invoice paid.' }] }
  assert.equal(p.restoreNames('Mark Sokolov asks; Mark waits.', full), 'Марк Соколов asks; Mark waits.')
  // A one-word name whose Latin form is another sender's name has no longer form: it stays Latin.
  const same = { title: 'T', parts: [{ from: 'Oleg', text: 'x' }, { from: 'Олег', text: 'y' }] }
  assert.equal(p.restoreNames('Oleg asks.', same), 'Oleg asks.')
  // Two different Cyrillic words with one transliteration: neither is restored alone.
  const two = { title: 'T', parts: [{ from: 'Ерин Иван', text: 'x' }, { from: 'Эрин Пётр', text: 'y' }] }
  assert.equal(p.transliterate('Ерин'), p.transliterate('Эрин'))
  assert.equal(p.restoreNames('Erin asks; Ivan waits; Erin Petr too.', two), 'Erin asks; Иван waits; Эрин Пётр too.')
})

test('names: kana and Thai names go to the model as written; Han (Chinese, kanji) and Georgian still get a placeholder', () => {
  for (const name of ['ターニャ', 'すずき はなこ', 'สมชาย', 'Ann ターニャ']) {
    const input = { title: 'T', parts: [{ from: name, text: 'x' }] }
    assert.match(userText(p.requestBody(input)), new RegExp(`\\[${name}\\]`), name)
    assert.equal(p.senderNames(input).size, 0, name)
    assert.equal(p.restoreNames(`${name} asks.`, input), `${name} asks.`)
  }
  // Measured raw with a Russian text: a Han name hangs the model (王伟, 田中), the placeholder answers.
  for (const name of ['გიორგი', '王伟', '田中', '鈴木 はなこ']) assert.match(userText(p.requestBody({ title: 'T', parts: [{ from: name, text: 'x' }] })), /\[Sender A\]/, name)
  // A name mixing such a script with another non-Latin one gets a placeholder.
  assert.match(userText(p.requestBody({ title: 'T', parts: [{ from: '王 გიორგი', text: 'x' }] })), /\[Sender A\]/)
})

test('dates: today, tonight, tomorrow and yesterday left in a line become the real date, from the newest message\'s local day', () => {
  const mon = Date.UTC(2026, 10, 30, 11, 5) // Mon 30 Nov 14:05 here
  assert.equal(p.guardDays("Dana needs the report by tomorrow; yesterday's build broke. Today, tonight.", mon), "Dana needs the report by Tue 1 Dec; Sun 29 Nov's build broke. Mon 30 Nov, Mon 30 Nov evening.")
  assert.equal(p.guardDays('Dana wants the slides by Tomorrow morning.', Date.UTC(2026, 10, 29, 21, 30)), 'Dana wants the slides by Tue 1 Dec morning.')
  assert.equal(p.guardDays('Олег просит отчёт до завтра, вчера всё упало, сегодня созвон.', mon), 'Олег просит отчёт до Tue 1 Dec, Sun 29 Nov всё упало, Mon 30 Nov созвон.')
  // Whole words only; without a date to count from the line stays as the model wrote it.
  assert.equal(p.guardDays('Tomorrowland todays завтрашний.', mon), 'Tomorrowland todays завтрашний.')
  assert.equal(p.guardDays('Dana needs it by tomorrow.', null), 'Dana needs it by tomorrow.')
  // The newest message's day: the last part with a time, or a no-content item's own time.
  assert.equal(p.newestTime({ parts: [{ time: mon - 3 * 86400000 }, { time: mon }, { self: true }] }), mon)
  assert.equal(p.newestTime({ preview: 'x', time: mon }), mon)
  assert.equal(p.newestTime({ parts: [{ text: 'x' }] }), null)
  assert.equal(p.newestTime({ parts: [{ text: 'x' }], time: undefined }), null)
  assert.equal(p.answerOf(200, lineAnswer('Dana needs it by tomorrow.').json, (raw) => p.finishLine(raw, { parts: [{ from: 'Dana', time: mon, text: 'x' }] })).line, 'Dana needs it by Tue 1 Dec.')
})

test('dates: a time that is no real date (1e20) is skipped when picking the newest, and never counted from', () => {
  const mon = Date.UTC(2026, 10, 30, 11, 5)
  assert.equal(p.newestTime({ parts: [{ time: mon }, { time: 1e20 }] }), mon)
  assert.equal(p.newestTime({ parts: [{ time: 1e20 }] }), null)
  assert.equal(p.newestTime({ preview: 'x', time: 1e20 }), null)
  assert.equal(p.guardDays('Dana needs it by tomorrow.', 1e20), 'Dana needs it by tomorrow.')
  // A part with no time of its own: the item's time stands for it.
  assert.equal(p.newestTime({ parts: [{ text: 'x' }], time: mon }), mon)
})

test('dates: the guard runs before the names go back, so a sender called Сегодня stays a name', () => {
  const mon = Date.UTC(2026, 10, 30, 11, 5)
  const input = { title: 'T', parts: [{ from: 'Сегодня', time: mon, text: 'x' }] }
  assert.match(userText(p.requestBody(input)), /\[Segodnia\]/)
  assert.equal(p.finishLine('Segodnia asks for the report by tomorrow.', input), 'Сегодня asks for the report by Tue 1 Dec.')
})

test('answer: the line is cut at 199 without splitting a surrogate pair; invisible and direction characters go', () => {
  const emoji = String.fromCodePoint(0x1f600)
  assert.equal(p.lineOf('a'.repeat(198) + emoji + 'tail'), 'a'.repeat(198) + '…')
  assert.equal(p.lineOf('a'.repeat(197) + emoji + 'tail'), 'a'.repeat(197) + emoji + '…')
  const odd = String.fromCharCode(0x202a) + 'Ann' + String.fromCharCode(0x200f, 0x2069) + ' waits'
  assert.equal(p.lineOf(odd), 'Ann waits')
})

test('content: each part is cut to 10,000 characters first, so an over-long earlier part never pushes the newest out', () => {
  const c = contentOf({ rev: 'r1', parts: [{ from: 'Ann', text: 'O'.repeat(60000) }, { from: 'Bob', text: 'Please confirm the Friday deploy.' }] }, 'r1')
  assert.deepEqual(c.parts.map((x) => x.text.length), [CONTENT_CAPS.part, 33])
  assert.match(userText(p.requestBody({ title: 'Deploy', parts: c.parts })), /Please confirm the Friday deploy\./)
  const d = contentOf({ rev: 'r1', parts: [{ text: 'start' }, { text: 'M'.repeat(70000) }, { text: 'newest ask' }] }, 'r1')
  assert.deepEqual(d.parts.map((x) => x.text.length), [5, CONTENT_CAPS.part, 10])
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
  // Nothing to read is an answer (no parts), not a failure.
  assert.deepEqual(contentOf({ rev: 'r1', parts: [{ text: '  ' }, { nope: 1 }] }, 'r1'), { ok: true, parts: [], images: [], droppedImages: 0 })
  assert.deepEqual(contentOf({ rev: 'r1', parts: [], images: [{ mime: 'image/gif', bytes: GIF }] }, 'r1').images.length, 1)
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

test('pictures: both ends are checked; a truncated picture is dropped alone', () => {
  const cut = (b, n) => b.slice(0, b.length - n)
  const webpBadSize = Uint8Array.from(WEBP)
  webpBadSize[4] += 1
  const pictures = [
    { mime: 'image/png', bytes: cut(PNG, 4) },
    { mime: 'image/jpeg', bytes: cut(JPEG, 1) },
    { mime: 'image/gif', bytes: cut(GIF, 1) },
    { mime: 'image/webp', bytes: cut(WEBP, 2) },
    { mime: 'image/webp', bytes: webpBadSize },
    { mime: 'image/png', bytes: PNG },
  ]
  const c = contentOf({ rev: 'r', parts: [{ text: 'hi' }], images: pictures }, 'r')
  assert.deepEqual(c.images.map((i) => i.mime), ['image/png'])
  assert.equal(c.droppedImages, 5)
  for (const [mime, b] of [['image/png', PNG], ['image/jpeg', JPEG], ['image/gif', GIF], ['image/webp', WEBP]]) assert.equal(contentOf({ rev: 'r', parts: [{ text: 'x' }], images: [{ mime, bytes: b }] }, 'r').images.length, 1, mime)
})

test('content: a Buffer view on a pool sends its own bytes only', () => {
  const pool = Buffer.alloc(PNG.length + 64, 7)
  PNG.forEach((b, i) => (pool[10 + i] = b))
  const view = pool.subarray(10, 10 + PNG.length)
  const c = contentOf({ rev: 'r', parts: [{ text: 't' }], images: [{ mime: 'image/png', bytes: view }] }, 'r')
  assert.equal(Buffer.from(c.images[0].base64, 'base64').length, PNG.length)
})