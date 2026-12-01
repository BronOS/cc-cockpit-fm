'use strict'
// `ccc fm`: this window's state, from memory, never waiting on the model. Plain text or
// `--json`; counts, states and our own error categories only: never fm's text, an item's text or a line.

const HELP = `fm: Apple's on-device model writing Inbox's summary lines (bronos.fm)

  ccc fm [status] [--json]   the model's state, Paused, this window's queue, the cache, counters, the last error
  ccc fm help                this text
`

const MODEL = {
  idle: 'idle (no collector has asked yet: no Inbox in this window)',
  starting: 'starting',
  ready: 'ready',
  notReady: 'not ready',
  license: 'not ready: the fm license is not agreed (run: sudo fm license)',
  noFm: 'no fm on this Mac (needs macOS 27 with Apple Intelligence)',
  noProcesses: 'off: this app has no ctx.processes (update cc-cockpit)',
  error: 'error',
}

const time = (ms) => new Date(ms).toISOString().slice(11, 19)

/** The status object: `{ model, paused, engine, cacheLines }`. */
function statusOf(serve, engine, cache, paused) {
  const s = serve.status()
  return { model: { state: s.state, reason: s.reason || null, pid: s.pid, restarts: s.restarts }, paused, ...engine.status(), cacheLines: cache.size() }
}

function text(st) {
  const m = st.model
  const model = `${MODEL[m.state] || m.state}${m.reason && m.state !== 'license' ? ` (${m.reason})` : ''}`
  const c = st.counters
  const noLine = Object.entries(c.noLine).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
  const e = st.lastError
  return [
    `model: ${model}`,
    `paused: ${st.paused ? 'yes (no requests, no lines shown)' : 'no'}`,
    `this window: ${st.items} items, ${st.annotations} lines shown, queue ${st.queue}${st.heldMs > 0 ? `, requests held ${Math.ceil(st.heldMs / 1000)} s more (a request timed out)` : ''}`,
    `cache: ${st.cacheLines === null ? 'not counted yet' : `${st.cacheLines} entries`} (app-wide)`,
    `requests ${c.requests}, cache hits ${c.cacheHits}, lines from content ${c.lines.content}, from preview ${c.lines.preview}, overflow retries ${c.overflowRetries}`,
    `no line: ${noLine}; content nulls ${c.contentNulls}; claims lost to another window ${c.claimsLost}`,
    `fm serve: ${m.pid ? `pid ${m.pid}` : 'not running'}, restarts ${m.restarts}`,
    `last error: ${e ? `${e.category}${e.code ? ` ${e.code}` : ''} at ${time(e.at)} UTC` : 'none'}`,
    '',
  ].join('\n')
}

/** The handler's answer for `argv`, given a function that builds the status now. */
function run(argv, status) {
  const words = argv.filter((a) => a !== '--json')
  const json = argv.includes('--json')
  const cmd = words[0] || 'status'
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return { stdout: HELP }
  if (cmd !== 'status' || words.length > 1) return { stderr: `fm: unknown command "${words.join(' ').slice(0, 60)}"\n${HELP}`, code: 2 }
  const st = status()
  return { stdout: json ? `${JSON.stringify(st, null, 2)}\n` : text(st) }
}

module.exports = { run, statusOf, text, HELP }
