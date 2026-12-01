'use strict'
// The model request and its answer.
//
// The budget is a character estimate, not a token count: measured on the real tokenizer (2026-11-29) English
// runs 5.0-5.2 characters a token, Russian 3.1-3.2, URLs and hex 1.7, so 2 characters a token is the margin.
// The whole prompt (instructions, schema, title, text, 200 tokens per picture) is kept under about 6K of
// the model's 8,192 tokens, which leaves room for the answer. A context overflow the estimate still missed is
// retried once with half the text.

const { INVISIBLE, isObj, own } = require('./util')

const BUDGET_CHARS = 12000 // 6K tokens at 2 characters a token
const IMAGE_CHARS = 400 // 200 tokens per picture at the same rate
const FIRST_SHARE = 0.25 // the item's opening gets at most a quarter of the text budget
const LINE_MAX = 200 // Annotation.line (Inbox's annotate contract)
const TITLE_MAX = 300 // FeedItem.title's cap

// Sender names in Cyrillic or Greek go to the model in Latin letters by a fixed table (Олег -> Oleg, Дмитрий Орлов
// -> Dmitrii Orlov, Νίκος -> Nikos), and each transliterated word is put back in the line. Measured on fm serve
// (macOS 27.2.1): asked to start its line with a Cyrillic or Greek name under the JSON schema, the model never answers,
// and the server stays wedged for every later request until it is restarted; a Latin name answers in about 1 s.
// Per word, because the model shortens names: a placeholder "Sender A" came back as "A", and "Dmitrii Orlov" may come
// back as "Dmitrii". A word that is not put back stays readable Latin.
// Kana (Japanese) and Thai names go as written: measured raw, with English and with Russian texts, the model
// answered with the name as written. Names in any other script go as "Sender A", "Sender B"...: measured raw,
// Georgian and Devanagari hang the same way, Han (王伟, 田中) answers with an English text but hangs with a Russian
// one (the placeholder answers there), and Arabic, Hebrew, Korean, Armenian answer with the model's own Latin form
// (the Armenian one a different name).
// Those hangs were measured with `line` generated first and no token cap; they are probably the runaway described
// at ANSWER_TOKENS (the Georgian case answers with needsReply first). Whether this table and the placeholders are
// still needed is to be measured again, one change at a time.
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u
// Only letters of these scripts (Script_Extensions: the Japanese long-vowel mark ー is Common by Script) besides Latin.
const NOT_AS_WRITTEN = /[^\P{L}\p{Script=Latin}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}]/u
// A letter outside Latin, Cyrillic and Greek: the name gets a placeholder.
const UNTABLED_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u
const CYRILLIC_OR_GREEK = /[\p{Script=Cyrillic}\p{Script=Greek}]/u
const placeholder = (i) => 'Sender ' + (i < 26 ? String.fromCharCode(65 + i) : 'Z' + i)

// Lower-case base letters (accents and the breve of й are taken off first, by NFD). Russian, Ukrainian,
// Belarusian, Serbian, Macedonian and Kazakh letters, roughly as in passports; Greek as in ELOT 743, simplified.
const TABLE = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', к: 'k', л: 'l', м: 'm', н: 'n',
  о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '',
  ы: 'y', ь: '', э: 'e', ю: 'iu', я: 'ia', є: 'ie', і: 'i', ґ: 'g', ђ: 'dj', ј: 'j', љ: 'lj', њ: 'nj', ћ: 'c',
  џ: 'dz', ѕ: 'dz', ә: 'a', ғ: 'gh', қ: 'q', ң: 'ng', ө: 'o', ұ: 'u', ү: 'u', һ: 'h',
  α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i', κ: 'k', λ: 'l', μ: 'm', ν: 'n',
  ξ: 'x', ο: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's', τ: 't', υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o',
})
const GREEK_PAIRS = Object.freeze({ ου: 'ou', αυ: 'av', ευ: 'ev', γγ: 'ng' })

/** One word in Latin letters by the table; Latin letters and other characters pass, an unknown letter is left out. */
function transliterate(word) {
  const base = String(word).normalize('NFD').replace(/\p{M}/gu, '')
  let out = ''
  for (let i = 0; i < base.length; ) {
    const ch = base[i]
    const lo = ch.toLowerCase()
    const pair = lo + (base[i + 1] || '').toLowerCase()
    let t
    let n = 1
    if (Object.hasOwn(GREEK_PAIRS, pair)) {
      t = GREEK_PAIRS[pair]
      n = 2
    } else if (Object.hasOwn(TABLE, lo)) t = TABLE[lo]
    else t = CYRILLIC_OR_GREEK.test(ch) ? '' : ch
    out += ch !== lo && t ? t[0].toUpperCase() + t.slice(1) : t
    i += n
  }
  // An all-capitals word stays all capitals (ЖУК -> ZHUK, not ZhUK).
  const w = String(word)
  if (w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase()) out = out.toUpperCase()
  return out
}

/** A Cyrillic or Greek name: its Latin form and [Latin word, original word] for each word (and hyphen part). */
function transliterateName(name) {
  const words = []
  const sent = name
    .split(/(\s+)/)
    .map((w) => {
      if (!CYRILLIC_OR_GREEK.test(w)) return w
      const t = transliterate(w)
      if (t) words.push([t, w])
      const parts = w.split('-')
      if (parts.length > 1) for (const p of parts) if (CYRILLIC_OR_GREEK.test(p) && transliterate(p)) words.push([transliterate(p), p])
      return t
    })
    .join('')
    .trim()
  return { sent, words }
}

/** The item's own text and names as it holds them: a form found here is someone else's, never restored. */
function itemText(input) {
  const parts = Array.isArray(input.parts) && input.parts.length > 0 ? input.parts : null
  const texts = [input.title, input.preview, input.from]
  if (parts) for (const p of parts) texts.push(p.text, p.from)
  return texts.filter((s) => typeof s === 'string').join('\n')
}

/**
 * real name -> the form the model reads, for the senders of `input` that need one: Latin letters for a Cyrillic
 * or Greek name, a placeholder for another script. A placeholder never occurs anywhere in the item's text or names (a
 * real sender called "Sender A", or mail text naming one, would be rewritten on the way back). The same input always
 * gives the same map, so the request and the restore agree.
 */
function senderNames(input) {
  const names = new Map()
  const parts = Array.isArray(input.parts) && input.parts.length > 0 ? input.parts : null
  const reals = []
  const add = (n) => {
    if (typeof n === 'string' && n && !reals.includes(n) && NON_LATIN_LETTER.test(n) && NOT_AS_WRITTEN.test(n)) reals.push(n)
  }
  if (parts) for (const p of parts) add(p.from)
  else add(input.from)
  if (reals.length === 0) return names
  const hay = itemText(input)
  let i = 0
  for (const real of reals) {
    const latin = UNTABLED_LETTER.test(real) ? '' : transliterateName(real).sent
    if (latin) {
      names.set(real, latin)
      continue
    }
    let ph
    do ph = placeholder(i++)
    while (hay.includes(ph))
    names.set(real, ph)
  }
  return names
}

const escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')

/**
 * The model's line with the real names put back: each placeholder and each transliterated full name, and each
 * transliterated word (a shortened name, a surname) unless two different words share it or the item already holds it
 * (another person's Latin name: then only the full name comes back). Whole tokens only (not inside a longer word), in
 * one pass over the line (a real name that contains a form is never rewritten again). Not cut: the caller cleans
 * before and cuts after, so a name split by odd spacing or near the end still comes back.
 */
function restoreNames(line, input) {
  if (typeof line !== 'string') return line
  const names = senderNames(input)
  if (names.size === 0) return line
  // A word character next to it (a letter, digit, combining mark or underscore) makes it part of a longer word.
  const token = (alts, flags = 'gu') => new RegExp('(?<![\\p{L}\\p{N}\\p{M}_])(?:' + alts + ')(?![\\p{L}\\p{N}\\p{M}_])', flags)
  const hay = itemText(input)
  const back = new Map()
  const shared = new Set()
  const offer = (form, real, whole) => {
    if (!form) return
    if (back.has(form) && back.get(form) !== real) shared.add(form)
    // In any case: the item's "mark" blocks Марк's "Mark", a Latin sender "oleg" blocks Олег's "Oleg".
    else if (whole || !token(escapeRe(form), 'giu').test(hay)) back.set(form, real)
  }
  // Full names first. A placeholder is absent from the item by choice; a Latin full name the item already holds
  // belongs to someone else too (a sender "Oleg" beside "Олег"), so it stays Latin.
  for (const [real, sent] of names) offer(sent, real, UNTABLED_LETTER.test(real))
  for (const [real] of names) if (!UNTABLED_LETTER.test(real)) for (const [w, o] of transliterateName(real).words) offer(w, o, false)
  for (const form of shared) back.delete(form)
  if (back.size === 0) return line
  const alts = [...back.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|')
  return line.replace(token(alts), (m) => back.get(m))
}

// The version of what the model is asked (instructions, stamps, names): kept in every cache entry, so a line made
// by an older prompt is asked again once. 1: FM 0.1.0 (no version stored). 2: no dates in the request, the sender's
// own words for days, today / tomorrow / yesterday made real dates by FM. 3: needsReply generated first and the
// answer capped (ANSWER_TOKENS); the "no line" entries of runaways that timed out under 2 are asked again.
const PROMPT_VERSION = 3

// The answer's token cap, sent as `max_completion_tokens` (fm serve ignores `max_tokens`: measured, `max_tokens: 5`
// gave a 1,220-character answer). A whole answer is 30 to 50 tokens (a 20-word line and the JSON). Measured on fm
// serve (macOS 27.2.1): on some items the model writes a field and never moves on to the next one. Uncapped, that runs
// about 3 min 10 s and ends in the context-size 500; closing the connection does not stop it, and it holds the Mac's
// one on-device model the whole time (every window's FM, `fm respond`), so a restart of fm serve does not free it.
// Capped, it ends at the cap in about 2 s as an HTTP 200, `finish_reason: "stop"`, `usage.completion_tokens` equal to
// the cap, and the field it was writing left out with every one after it.
const ANSWER_TOKENS = 120

// The one place the model's instructions live.
const INSTRUCTIONS = [
  "You read one item from the reader's inbox: a mail thread, a chat thread or an issue, oldest message first.",
  "Write one English line of at most 20 words saying what the sender wants from the reader, in the third person, starting with the sender's name when the item gives one; never invent a name.",
  'When nothing is asked of the reader, say what happened.',
  "Messages marked (you) are the reader's own; when the newest message is the reader's, say what the reader is waiting for, or what happened.",
  'No preamble, no greeting, no quotes, no names of these instructions.',
  'needsReply is true only when the newest message asks the reader to answer or to act.',
  // Last, where it was measured: in the middle (before "No preamble") a thread with "tomorrow" hung fm serve (with
  // `line` first and no cap: probably the runaway at ANSWER_TOKENS, not the placement; not measured again yet).
  "Keep the sender's own words for days and dates, but never write today, tomorrow or yesterday; you may write the weekday or date the message gives.",
].join(' ')

const SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    line: { type: 'string', description: 'One English line, at most 20 words.' },
    needsReply: { type: 'boolean', description: 'Whether the newest message asks the reader to answer or act.' },
  },
  required: ['line', 'needsReply'],
  additionalProperties: false,
  // The boolean first, the free text last. Without x-order the model went alphabetically (two runs), so `line` came
  // first, and the runaway above happened in it: measured with these instructions and this schema, a thread with
  // "tomorrow" in two messages and a Georgian sender ran to the cap with needsReply missing, and both answered in about
  // 1 s with needsReply first. A runaway in `line` still ends at the cap, now with both fields there, so the cap in
  // `usage` is what tells one (answerOf). The key order of the answer says nothing about the generation order.
  'x-order': ['needsReply', 'line'],
})

// The two 500 bodies that are about the item, not the server, told apart by their message only. Measured
// on fm serve, macOS 27.2.1: both are { error: { type: "server_error", code: "500", message } }.
const ERROR_TEXTS = Object.freeze({
  overflow: "exceeded the model's context size",
  guardrail: "safety guardrails were triggered",
})

/** The characters left for the item's text with `images` pictures, scaled by `factor` (1, or 0.5 on the overflow retry). */
function textBudget(images, title, factor = 1) {
  const fixed = INSTRUCTIONS.length + JSON.stringify(SCHEMA).length + String(title || '').length + IMAGE_CHARS * images
  return Math.max(500, Math.floor((BUDGET_CHARS - fixed) * factor))
}

const pad = (n) => String(n).padStart(2, '0')
// The model is given no date or time at all. Measured on fm serve: it cannot count days ("завтра" written as the sent
// day, a thread's "tomorrow" as a wrong Friday), and with stamps in the headers it copied one as a deadline ("by Mon
// 30 Nov 2026, 14:05"); without them it keeps the sender's words, and FM turns today, tomorrow and yesterday into real
// dates itself (guardDays), counted from the parts' times in code. Never today's date: a cached line would be right
// only on the day it was made.
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Relative days the model left in its line, with the day they stand for counted from the newest message. The model
// is told to keep the sender's words but never write them, and measured, it still kept "tomorrow" 3 times in 12; a
// cached line keeps it for days. The model's own day arithmetic is worse (wrong in more than 1 of 10), so FM counts.
const RELATIVE_DAYS = Object.freeze({ today: [0, ''], tonight: [0, ' evening'], tomorrow: [1, ''], yesterday: [-1, ''], сегодня: [0, ''], завтра: [1, ''], послезавтра: [2, ''], вчера: [-1, ''] })
const RELATIVE_RE = new RegExp('(?<![\\p{L}\\p{N}_])(?:' + Object.keys(RELATIVE_DAYS).sort((a, b) => b.length - a.length).join('|') + ')(?![\\p{L}\\p{N}_])', 'giu')

/** The newest message's time: the last part with one, or a no-content item's own time; null when none is known. */
function newestTime(input) {
  if (Array.isArray(input.parts)) for (let i = input.parts.length - 1; i >= 0; i--) if (input.parts[i] && realTime(input.parts[i].time)) return input.parts[i].time
  // No part with a time (or no parts): the item's own time stands for its newest message.
  return realTime(input.time) ? input.time : null
}

/** A time a Date can show: finite and > 0 is not enough (1e20 makes an Invalid Date, "undefined NaN undefined"). */
function realTime(t) {
  return typeof t === 'number' && t > 0 && Number.isFinite(new Date(t).getTime())
}

/** "by tomorrow" -> "by Tue 1 Dec", counted in the Mac's zone from `ms`; left as it is without a time. */
function guardDays(line, ms) {
  if (typeof line !== 'string' || !realTime(ms)) return line
  const base = new Date(ms)
  return line.replace(RELATIVE_RE, (m) => {
    const [k, tail] = RELATIVE_DAYS[m.toLowerCase()]
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + k)
    return WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + tail
  })
}

/**
 * The model's line, cleaned, as FM shows it: the relative days made real dates, then the sender names put back.
 * In that order, so a real name that is such a word (a sender called Сегодня, sent as Segodnia) stays a name.
 */
function finishLine(raw, input) {
  return restoreNames(guardDays(raw, newestTime(input)), input)
}

/** One message as the model reads it: a header line (who, (you), when), then its text. `names`: see senderNames. */
function renderPart(p, names) {
  const who = (p.from && names && names.get(p.from)) || p.from || (p.self ? 'the reader' : 'someone')
  return `[${who}${p.self ? ' (you)' : ''}]\n${p.text}`
}

const cutEnd = (s, max) => (s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s)

/**
 * The text of `parts` (oldest first) in `budget` characters: the first part's start (at most a quarter),
 * then the newest part whole (cut at its end only when it alone is over), then earlier parts going backwards
 * while they fit whole. Left-out parts are said, so the model knows the thread is longer.
 */
function cutParts(parts, budget, names) {
  const render = (p) => renderPart(p, names)
  if (parts.length === 0) return ''
  if (parts.length === 1) return cutEnd(render(parts[0]), budget)
  const SEP = '\n\n'
  const first = cutEnd(render(parts[0]), Math.floor(budget * FIRST_SHARE))
  let left = budget - first.length - SEP.length
  const newest = render(parts[parts.length - 1])
  const kept = []
  if (newest.length > left) kept.push(cutEnd(newest, Math.max(0, left)))
  else {
    kept.push(newest)
    left -= newest.length
    for (let i = parts.length - 2; i >= 1; i--) {
      const t = render(parts[i])
      if (t.length + SEP.length > left) break
      kept.unshift(t)
      left -= t.length + SEP.length
    }
  }
  const omitted = parts.length - 1 - kept.length
  // The note costs a few characters the budget did not count; the margin of the 2-characters estimate covers it.
  const note = omitted > 0 ? [`(${omitted} earlier message${omitted === 1 ? '' : 's'} left out)`] : []
  return [first, ...note, ...kept].join(SEP)
}

/**
 * The POST /v1/chat/completions body. `input`: `{ title, parts?, preview?, images? }` (parts from content,
 * else the preview). `stream: false` always: fm serve streams otherwise (measured).
 */
function requestBody(input, factor = 1) {
  const title = cutEnd(String(input.title || ''), TITLE_MAX)
  const images = Array.isArray(input.images) ? input.images : []
  const budget = textBudget(images.length, title, factor)
  // Without content the item's own sender (FeedItem.from) is all the model has to name; with content each part says it.
  const names = senderNames(input)
  const sender = typeof input.from === 'string' && input.from ? names.get(input.from) || input.from : ''
  const from = sender ? `From: ${cutEnd(sender, 120)}\n` : ''
  const body = Array.isArray(input.parts) && input.parts.length > 0 ? cutParts(input.parts, budget, names) : `${from}Preview: ${cutEnd(String(input.preview || ''), budget)}`
  const text = `Title: ${title}\n\n${body}`
  const content = images.length === 0 ? text : [{ type: 'text', text }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.base64}` } }))]
  return {
    model: 'system',
    stream: false,
    temperature: 0,
    max_completion_tokens: ANSWER_TOKENS,
    messages: [
      { role: 'system', content: INSTRUCTIONS },
      { role: 'user', content },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'annotation', schema: SCHEMA } },
  }
}

/**
 * The model's line: one line, whitespace folded, invisible and direction characters taken out, at most 200
 * characters (cut never inside a surrogate pair), or null when nothing is left. Cached lines are read through it too.
 */
/** One line: invisible and direction characters out, whitespace and controls folded to one space, trimmed. */
function cleanLine(v) {
  return v.slice(0, LINE_MAX * 8).replace(INVISIBLE, '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
}

function lineOf(v) {
  if (typeof v !== 'string') return null
  const one = cleanLine(v)
  if (!one) return null
  if (one.length <= LINE_MAX) return one
  let cut = one.slice(0, LINE_MAX - 1)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut}…`
}

const errorMessage = (body) => {
  const e = isObj(body) ? own(body, 'error') : null
  const m = isObj(e) ? own(e, 'message') : null
  return typeof m === 'string' ? m : ''
}

/** Whether a 200 answer ran to the token cap: a runaway, whatever its JSON holds (fm serve says `finish_reason: "stop"`). */
function hitCap(body) {
  const usage = isObj(body) ? own(body, 'usage') : null
  const used = isObj(usage) ? own(usage, 'completion_tokens') : null
  return typeof used === 'number' && used >= ANSWER_TOKENS
}

/**
 * What an answer means. `{ kind: 'line', line, labels }`; `{ kind: 'noLine', why }` (final for that
 * rev: guardrail, refusal, filter, empty, bad); `{ kind: 'overflow' }`; `{ kind: 'runaway' }` (the answer ran to the
 * cap, or needsReply is missing: never a line, and asking the same again gives the same at temperature 0, so the
 * engine changes what it asks or gives up for that rev); `{ kind: 'retry', code }` (anything else: an unknown 500 is
 * retried, never cached as no line). Only the model's own message content being unreadable
 * (`bad`) is final; a 200 that is not JSON or has no choice or message is a glitch of the server and is retried.
 * `body` is the parsed JSON or null. `restore(raw)`, when given, maps the model's raw line before it is cleaned and
 * cut (the sender names put back). Never throws.
 */
function answerOf(status, body, restore) {
  if (status === 200) {
    const choices = isObj(body) ? own(body, 'choices') : null
    const choice = Array.isArray(choices) ? choices[0] : null
    if (!isObj(choice)) return { kind: 'retry', code: status }
    if (own(choice, 'finish_reason') === 'content_filter') return { kind: 'noLine', why: 'filter' }
    const msg = own(choice, 'message')
    if (!isObj(msg)) return { kind: 'retry', code: status }
    const refusal = own(msg, 'refusal')
    if (refusal !== null && refusal !== undefined) return { kind: 'noLine', why: 'refusal' }
    // Before the content is read: a cut answer may not parse, and "bad" would be final.
    if (hitCap(body)) return { kind: 'runaway' }
    const content = own(msg, 'content')
    if (typeof content !== 'string') return { kind: 'noLine', why: 'bad' }
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      return { kind: 'noLine', why: 'bad' }
    }
    if (!isObj(parsed)) return { kind: 'noLine', why: 'bad' }
    // The cap's mark when no `usage` came: fm serve leaves out the field it was writing and every one after it (measured
    // with a cap of 10: `{"needsReply": true}`, completion_tokens 10). An empty line is the model's own; a missing one is not.
    if (typeof own(parsed, 'needsReply') !== 'boolean' || typeof own(parsed, 'line') !== 'string') return { kind: 'runaway' }
    const raw = own(parsed, 'line')
    // Cleaned first (a placeholder split by odd spacing is whole again), then the names restored, then cut.
    const line = lineOf(restore && typeof raw === 'string' ? restore(cleanLine(raw)) : raw)
    if (!line) return { kind: 'noLine', why: 'empty' }
    return { kind: 'line', line, labels: own(parsed, 'needsReply') === true ? ['needs-reply'] : [] }
  }
  if (status === 500) {
    const m = errorMessage(body)
    if (m.includes(ERROR_TEXTS.overflow)) return { kind: 'overflow' }
    if (m.includes(ERROR_TEXTS.guardrail)) return { kind: 'noLine', why: 'guardrail' }
  }
  return { kind: 'retry', code: status }
}

module.exports = { ANSWER_TOKENS, BUDGET_CHARS, IMAGE_CHARS, INSTRUCTIONS, SCHEMA, ERROR_TEXTS, LINE_MAX, textBudget, cutParts, renderPart, requestBody, lineOf, answerOf, senderNames, restoreNames, transliterate, PROMPT_VERSION, guardDays, newestTime, finishLine }
