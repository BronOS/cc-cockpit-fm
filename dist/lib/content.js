'use strict'
// FeedContent as FM takes it from a source's `content(id)` (design §4; spec review A1, A3, A9, A10). The source
// is another plugin, so its answer is untrusted: the caps are checked again here, whatever the source promised.
//
// - The rev must be exactly the rev FM queued (A1); anything else is "no content" and the item is tried later.
// - Text: control characters dropped (newlines and tabs kept), at most 200 parts, at most 50,000 characters in
//   all, cut the way the sources cut (A3): the oldest parts dropped whole, never the first (the item's opening).
// - Pictures: at most 4, the four types only, each 1 byte to 700 KiB (L1), and the magic bytes must match the
//   mime (A9: a truncated or mislabelled picture made the model invent "a black screen"). A bad picture is
//   dropped alone; the text stays.
// - No text at all is null (A10): the item then goes the title + preview way after its retries.

const { isObj, own } = require('./util')

const CONTENT_CAPS = Object.freeze({ text: 50000, from: 120, parts: 200, images: 4, imageBytes: 700 * 1024 })
const MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** Whether `b` starts the way a `mime` file must (PNG, JPEG, GIF87a/89a, RIFF....WEBP). */
function magicOk(mime, b) {
  const at = (i, bytes) => b.length >= i + bytes.length && bytes.every((x, k) => b[i + k] === x)
  if (mime === 'image/png') return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (mime === 'image/jpeg') return at(0, [0xff, 0xd8, 0xff])
  if (mime === 'image/gif') return at(0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || at(0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  if (mime === 'image/webp') return at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])
  return false
}

/** Text with CRLF folded and control characters (but newline and tab) dropped. */
function cleanText(v) {
  if (typeof v !== 'string') return null
  return v.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim()
}

/** A one-line name cut to `max`, or null. */
function nameOf(v, max) {
  if (typeof v !== 'string') return null
  const one = v.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
  if (!one) return null
  return one.length > max ? one.slice(0, max) : one
}

/** A rev the way Inbox's feed check reads it (`line(v, CAPS.rev)` in feed.js), so it compares with the queued one. */
function revOf(v) {
  if (typeof v !== 'string') return null
  const one = v.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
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

/** Keep the total text at most `cap`: drop the oldest parts but the first, then cut what is still over. */
function capParts(parts, cap) {
  const total = () => parts.reduce((n, p) => n + p.text.length, 0)
  while (parts.length > 2 && total() > cap) parts.splice(1, 1)
  // Two parts (or one) still over: the newest gets cut at its end first, then the first part.
  for (let i = parts.length - 1; i >= 0 && total() > cap; i--) {
    const over = total() - cap
    const p = parts[i]
    p.text = p.text.slice(0, Math.max(0, p.text.length - over))
  }
  return parts.filter((p) => p.text.length > 0)
}

/** One picture as a base64 data-URL piece, or null when it breaks a rule. */
function imageOf(raw) {
  if (!isObj(raw)) return null
  const mime = own(raw, 'mime')
  const bytes = own(raw, 'bytes')
  if (!MIMES.includes(mime) || !(bytes instanceof Uint8Array)) return null
  // byteLength, never the ArrayBuffer's: a Buffer view on Node's pool carries other memory (A9).
  if (bytes.byteLength < 1 || bytes.byteLength > CONTENT_CAPS.imageBytes) return null
  if (!magicOk(mime, bytes)) return null
  return { mime, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') }
}

/**
 * `content(id)`'s answer checked against the queued `rev`: `{ ok: true, parts, images, droppedImages }` or
 * `{ ok: false, why }` with `why` one of `null` (the source said null), `shape`, `rev`, `empty`. Never throws.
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
  if (parts.length === 0) return { ok: false, why: 'empty' }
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
