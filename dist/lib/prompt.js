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

// Sender names with letters outside the Latin script go to the model as "Sender A", "Sender B"... and come back
// in the line. Measured on fm serve (macOS 27.2.1): a request whose model must write a Cyrillic or Greek
// sender's name at the start of its line under the JSON schema never answers (Latin, accented Latin and Chinese
// names answer in about 1 s; without the schema or without "starting with the sender's name" it answers too),
// and the server stays wedged for every later request until it is restarted. The model writes the placeholder
// like any Latin name. Every non-Latin name is replaced, not only those two scripts: nobody measured the rest.
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u
const placeholder = (i) => 'Sender ' + (i < 26 ? String.fromCharCode(65 + i) : 'Z' + i)

/**
 * real name -> placeholder for the senders of `input` that need one. A placeholder never occurs anywhere in the
 * item's text or names (a real sender called "Sender A", or mail text naming one, would be rewritten on the way
 * back). The same input always gives the same map, so the request and the restore agree.
 */
function senderNames(input) {
  const names = new Map()
  const parts = Array.isArray(input.parts) && input.parts.length > 0 ? input.parts : null
  const reals = []
  const add = (n) => {
    if (typeof n === 'string' && n && !reals.includes(n) && NON_LATIN_LETTER.test(n)) reals.push(n)
  }
  if (parts) for (const p of parts) add(p.from)
  else add(input.from)
  if (reals.length === 0) return names
  const texts = [input.title, input.preview, input.from]
  if (parts) for (const p of parts) texts.push(p.text, p.from)
  const hay = texts.filter((s) => typeof s === 'string').join('\n')
  let i = 0
  for (const real of reals) {
    let ph
    do ph = placeholder(i++)
    while (hay.includes(ph))
    names.set(real, ph)
  }
  return names
}

const escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')

/**
 * The model's line with each placeholder put back to the real name: whole tokens only (not inside a longer word),
 * in one pass over the line (a real name that contains a placeholder is never rewritten again). Not cut: the
 * caller cuts after, so a name near the end is never left as a cut placeholder.
 */
function restoreNames(line, input) {
  if (typeof line !== 'string') return line
  const names = senderNames(input)
  if (names.size === 0) return line
  const back = new Map([...names].map(([real, ph]) => [ph, real]))
  const alts = [...back.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|')
  // A word character next to it (a letter, digit, combining mark or underscore) makes it part of a longer word.
  const re = new RegExp('(?<![\\p{L}\\p{N}\\p{M}_])(?:' + alts + ')(?![\\p{L}\\p{N}\\p{M}_])', 'gu')
  return line.replace(re, (m) => back.get(m))
}

// The one place the model's instructions live.
const INSTRUCTIONS = [
  "You read one item from the reader's inbox: a mail thread, a chat thread or an issue, oldest message first.",
  "Write one English line of at most 20 words saying what the sender wants from the reader, in the third person, starting with the sender's name when the item gives one; never invent a name.",
  'When nothing is asked of the reader, say what happened.',
  "Messages marked (you) are the reader's own; when the newest message is the reader's, say what the reader is waiting for, or what happened.",
  'No preamble, no greeting, no quotes, no names of these instructions.',
  'needsReply is true only when the newest message asks the reader to answer or to act.',
].join(' ')

const SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    line: { type: 'string', description: 'One English line, at most 20 words.' },
    needsReply: { type: 'boolean', description: 'Whether the newest message asks the reader to answer or act.' },
  },
  required: ['line', 'needsReply'],
  additionalProperties: false,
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
function stamp(ms) {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

/** One message as the model reads it: a header line (who, (you), when), then its text. `names`: see senderNames. */
function renderPart(p, names) {
  const who = (p.from && names && names.get(p.from)) || p.from || (p.self ? 'the reader' : 'someone')
  const head = [who + (p.self ? ' (you)' : ''), p.time ? stamp(p.time) : null].filter(Boolean).join(', ')
  return `[${head}]\n${p.text}`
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

/**
 * What an answer means. `{ kind: 'line', line, labels }`; `{ kind: 'noLine', why }` (final for that
 * rev: guardrail, refusal, filter, empty, bad); `{ kind: 'overflow' }`; `{ kind: 'retry', code }` (anything
 * else: an unknown 500 is retried, never cached as no line). Only the model's own message content being unreadable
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
    const content = own(msg, 'content')
    if (typeof content !== 'string') return { kind: 'noLine', why: 'bad' }
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      return { kind: 'noLine', why: 'bad' }
    }
    if (!isObj(parsed)) return { kind: 'noLine', why: 'bad' }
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

module.exports = { BUDGET_CHARS, IMAGE_CHARS, INSTRUCTIONS, SCHEMA, ERROR_TEXTS, LINE_MAX, textBudget, cutParts, renderPart, requestBody, lineOf, answerOf, senderNames, restoreNames }
