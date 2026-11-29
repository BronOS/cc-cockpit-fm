'use strict'
// FeedContent as FM takes it from a source's `content(id)`. The source
// is another plugin, so its answer is untrusted: the caps are checked again here, whatever the source promised.
//
// - The rev must be exactly the rev FM queued; anything else is "no content" and the item is tried later.
// - Text: control characters dropped (newlines and tabs kept), each part at most 10,000 characters (the
//   contract's cap; a source may cut lower), at most 200 parts, at most 50,000 characters in all: the oldest parts
//   dropped whole, never the first (the item's opening) and never the newest. The per-part cap comes first, so one
//   over-long part cannot push the newest message out. Raw strings are sliced before any regex runs on them.
// - Pictures: at most 4, the four types only, each 1 byte to 700 KiB, and the magic bytes must match the
//   mime (a truncated or mislabelled picture made the model invent "a black screen"). A bad picture is
//   dropped alone; the text stays.
// - Nothing to read (`parts: []`, or parts with no text left: an empty mail, only deleted messages) is an answer,
//   not a failure: `ok` with no parts, and the line is made from title + preview at once, pictures included.
//   Only `null` means "not now" and is retried.

const { INVISIBLE, isObj, own } = require('./util')

const CONTENT_CAPS = Object.freeze({ text: 50000, part: 10000, from: 120, parts: 200, images: 4, imageBytes: 700 * 1024 })
const MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * Whether `b` starts and ends the way a `mime` file must: a truncated picture has the right start and a missing
 * end. PNG: the signature, then the IEND chunk last; JPEG: FF D8 FF ... FF D9; GIF87a/89a ... 3B; WebP: RIFF, a
 * size field equal to the length less 8, WEBP.
 */
function magicOk(mime, b) {
  const at = (i, bytes) => i >= 0 && b.length >= i + bytes.length && bytes.every((x, k) => b[i + k] === x)
  const end = (bytes) => at(b.length - bytes.length, bytes)
  if (mime === 'image/png') return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && end([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  if (mime === 'image/jpeg') return at(0, [0xff, 0xd8, 0xff]) && end([0xff, 0xd9])
  if (mime === 'image/gif') return (at(0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || at(0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) && end([0x3b])
  if (mime === 'image/webp') {
    if (!at(0, [0x52, 0x49, 0x46, 0x46]) || !at(8, [0x57, 0x45, 0x42, 0x50])) return false
    const size = b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)
    return size >>> 0 === b.length - 8
  }
  return false
}

/** Cut at `max` code units, never inside a surrogate pair. */
function cutAt(s, max) {
  if (s.length <= max) return s
  const last = s.charCodeAt(max - 1)
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/** Text with CRLF folded and control characters (but newline and tab) dropped, at most 10,000 characters. */
function cleanText(v) {
  if (typeof v !== 'string') return null
  // Twice the cap before the regexes: CRLF folding and dropped characters only shorten it.
  return cutAt(v.slice(0, CONTENT_CAPS.part * 2).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim(), CONTENT_CAPS.part)
}

/** A one-line name cut to `max`, or null. */
function nameOf(v, max) {
  if (typeof v !== 'string') return null
  const one = v.slice(0, max * 4).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
  if (!one) return null
  return cutAt(one, max)
}

/** A rev the way Inbox's feed check reads it (`line(v, CAPS.rev)` in feed.js), so it compares with the queued one. */
function revOf(v) {
  if (typeof v !== 'string') return null
  const one = v.replace(INVISIBLE, '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
  if (!one) return null
  return one.length > 100 ? `${one.slice(0, 99)}…` : one
}

const posTime = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

function partOf(raw) {
  if (!isObj(raw)) return null
  const text = cleanText(own(raw, 'text'))
  if (!text) return null
  const out = { text }
  const from = nameOf(own(raw, 'from'), CONTENT_CAPS.from)
  if (from) out.from = from
  const time = posTime(own(raw, 'time'))
  if (time !== undefined) out.time = time
  if (own(raw, 'self') === true) out.self = true
  return out
}

/**
 * Keep the total text at most `cap`: drop the oldest parts but the first. Each part is already at most
 * 10,000, so the first and the newest (20,000 at most) always fit and neither is ever cut here.
 */
function capParts(parts, cap) {
  let total = parts.reduce((n, p) => n + p.text.length, 0)
  while (parts.length > 2 && total > cap) total -= parts.splice(1, 1)[0].text.length
  return parts
}

/** One picture as a base64 data-URL piece, or null when it breaks a rule. */
function imageOf(raw) {
  if (!isObj(raw)) return null
  const mime = own(raw, 'mime')
  const bytes = own(raw, 'bytes')
  if (!MIMES.includes(mime) || !(bytes instanceof Uint8Array)) return null
  // byteLength, never the ArrayBuffer's: a Buffer view on Node's pool carries other memory.
  if (bytes.byteLength < 1 || bytes.byteLength > CONTENT_CAPS.imageBytes) return null
  if (!magicOk(mime, bytes)) return null
  return { mime, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') }
}

/**
 * `content(id)`'s answer checked against the queued `rev`: `{ ok: true, parts, images, droppedImages }` (`parts`
 * may be empty: nothing to read) or `{ ok: false, why }` with `why` one of `null` (the source said null), `shape`,
 * `rev`. Never throws.
 */
function contentOf(raw, rev) {
  if (raw === null || raw === undefined) return { ok: false, why: 'null' }
  if (!isObj(raw)) return { ok: false, why: 'shape' }
  if (revOf(own(raw, 'rev')) !== rev) return { ok: false, why: 'rev' }
  const list = own(raw, 'parts')
  if (!Array.isArray(list)) return { ok: false, why: 'shape' }
  // Bound the work on a hostile huge array: the first part and the newest ones are what the cut keeps.
  const picked = list.length > CONTENT_CAPS.parts ? [list[0], ...list.slice(list.length - CONTENT_CAPS.parts + 1)] : list
  let parts = []
  for (const p of picked) {
    const part = partOf(p)
    if (part) parts.push(part)
  }
  parts = capParts(parts, CONTENT_CAPS.text)
  const rawImages = own(raw, 'images')
  const images = []
  let droppedImages = 0
  if (Array.isArray(rawImages)) {
    for (const r of rawImages.slice(0, 64)) {
      const img = images.length < CONTENT_CAPS.images ? imageOf(r) : null
      if (img) images.push(img)
      else droppedImages++
    }
    droppedImages += Math.max(0, rawImages.length - 64)
  }
  return { ok: true, parts, images, droppedImages }
}

module.exports = { CONTENT_CAPS, MIMES, magicOk, contentOf }
