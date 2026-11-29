'use strict'
// The `fm serve --socket` child and its health.
//
// - One child per window through `ctx.processes` (argv, no shell). An app without `ctx.processes` leaves FM idle.
// - The socket sits in a folder of its own, made 0700 by mkdtemp and named for the host's pid, one folder per
//   spawn: fm serve makes the socket 0755, so the folder is the only guard, and a stopping fm serve unlinks its
//   path even when another server has bound it since (measured), so two children never share one.
// - macOS caps a socket path at 104 bytes and fm serve says nothing about one over it: it prints "listening" and
//   never makes the socket (measured). So the length is checked here (`$TMPDIR` first, `/tmp` second), and a
//   socket that is not there 10 s after the spawn gets the child killed and restarted with the backoff.
// - Ready = a connect and `GET /health` with the `system` model `available`: every 2 s for 30 s after a spawn,
//   then every 5 minutes. Until then FM asks nothing; the reason stays for `ccc fm status` (never the log: it
//   is the API's text). A failed check is followed by the next one 2 s later; three in a row on a child that
//   answered before (wedged: connected, answering nothing) kill it, and the exit restarts it with the backoff.
//   A chat request that times out asks for a check at once (`trouble()`).
// - Health checks belong to one child: a restart while an old child's check still waits for its deadline gets
//   its own checks at once (one shared "checking" flag left the new child unchecked and stuck at starting).
// - Exit 69 is fm's "license not agreed" (man fm: it asks on stdin, which is closed at once, so it exits): no restart loop, the same 5-minute check as "no fm". Any other
//   exit restarts it after 2 s, doubling to 5 minutes; a child that was up 10 minutes starts the backoff again.
// - Folders of hosts that are gone (a SIGKILLed window leaves its socket behind) are swept at start: only a real
//   folder (lstat, never a link) owned by this user; anything else with the name is left alone, since another
//   local user can make names in /tmp.
// - A spawn the host refuses is "no fm" only when the program cannot run; the 16-process cap or a bad argument is
//   an error. Either is tried again after 5 minutes.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { request } = require('./http')
const { isObj, own, realClock, why } = require('./util')

const SOCKET_MAX = 103 // bytes; sun_path is 104 with its NUL
const PREFIX = 'bronos-fm-'
const T = Object.freeze({
  restartMin: 2000,
  restartMax: 5 * 60000,
  resetAfter: 10 * 60000,
  earlyEvery: 2000,
  earlyFor: 30000,
  lateEvery: 5 * 60000,
  noSocketAfter: 10000,
  healthMs: 3000,
  recheck: 5 * 60000, // no fm, license
  failedChecks: 3, // in a row, on a child that answered before: killed
})
const LICENSE_EXIT = 69

/** One-line text for the status (Apple's reason from /health, never item text), at most 200 characters. */
const short = (v) => (typeof v === 'string' ? v.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 200) : '')

/** Whether a pid is alive (EPERM: alive, someone else's). */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/**
 * Delete `bronos-fm-<pid>-*` folders in `base` whose pid is gone: real folders owned by `uid` only (default this
 * process's user). Returns how many. Never throws.
 */
function sweep(base, ownPid, uid = process.getuid()) {
  let n = 0
  let names = []
  try {
    names = fs.readdirSync(base)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue
    const pid = Number(name.slice(PREFIX.length).split('-')[0])
    if (!Number.isInteger(pid) || pid <= 0 || pid === ownPid || alive(pid)) continue
    const p = path.join(base, name)
    try {
      const st = fs.lstatSync(p)
      if (!st.isDirectory() || st.uid !== uid) continue
      fs.rmSync(p, { recursive: true, force: true })
      n++
    } catch {}
  }
  return n
}

/** The base folder whose socket path fits, or null: `$TMPDIR`, else `/tmp`. */
function socketBase(bases, pid) {
  // mkdtemp adds 6 characters; the folder name and `/fm.sock` are fixed.
  for (const b of bases) {
    const probe = path.join(b, `${PREFIX}${pid}-XXXXXX`, 'fm.sock')
    if (Buffer.byteLength(probe) <= SOCKET_MAX) return b
  }
  return null
}

/**
 * The child's owner. `opts`: `processes` (ctx.processes, may be absent), `clock`, `log`, `onState()` (any state
 * change), `bases` (default [os.tmpdir(), '/tmp']), `pid` (default process.pid), `argv0` (default 'fm').
 * `state`: `idle`, `starting`, `ready`, `notReady` (with `reason`), `license`, `noFm`, `noProcesses`, `error`.
 */
function createServe(opts) {
  const clock = opts.clock || realClock
  const log = opts.log || { info() {}, warn() {} }
  const onState = opts.onState || (() => {})
  const pid = opts.pid || process.pid
  const bases = opts.bases || [os.tmpdir(), '/tmp']
  const argv0 = opts.argv0 || 'fm'
  const s = { state: 'idle', reason: '', child: null, dir: null, socket: null, spawnedAt: 0, connected: false, restarts: 0, backoff: 0, timer: null, checkingChild: null, retiring: null, fails: 0, stopped: false, started: false, lastExit: null }

  const set = (state, reason = '') => {
    if (s.state === state && s.reason === reason) return
    const was = s.state
    s.state = state
    s.reason = reason
    // The state only: a reason can be the API's own text from /health.
    if (was !== state) log.info(`fm: ${state}`)
    try {
      onState()
    } catch (e) {
      log.warn(`fm: state listener: ${why(e)}`)
    }
  }
  const later = (ms, fn) => {
    clock.clearTimeout(s.timer)
    s.timer = clock.setTimeout(() => {
      s.timer = null
      if (!s.stopped) fn()
    }, ms)
  }
  const removeDir = (dir) => {
    if (!dir) return
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }

  function spawn() {
    if (s.stopped) return
    const base = socketBase(bases, pid)
    if (!base) return set('error', 'no folder with a short enough socket path')
    let dir
    try {
      dir = fs.mkdtempSync(path.join(base, `${PREFIX}${pid}-`))
    } catch (e) {
      set('error', 'cannot make the socket folder')
      log.warn(`fm: mkdtemp: ${why(e)}`)
      return later(T.recheck, spawn)
    }
    const socket = path.join(dir, 'fm.sock')
    let child
    try {
      child = opts.processes.spawn([argv0, 'serve', '--socket', socket], { cwd: dir })
    } catch (e) {
      removeDir(dir)
      // The host says "cannot run <program>" when the program is missing or not executable (its own text,
      // src/host/ctx/processes.ts); the cap (a RangeError) and a refused argument are not a missing fm.
      const missing = !(e instanceof RangeError) && e instanceof Error && /cannot run|ENOENT/.test(e.message)
      if (missing) set('noFm', 'fm is not on the PATH or cannot run')
      else {
        set('error', e instanceof RangeError ? 'this plugin runs too many processes' : 'the host refused to start fm serve')
        log.warn(`fm: spawn refused (${e && e.name ? e.name : 'Error'})`)
      }
      return later(T.recheck, spawn)
    }
    Object.assign(s, { child, dir, socket, spawnedAt: clock.now(), connected: false, fails: 0 })
    set('starting')
    child.onExit((exit) => onExit(child, dir, exit))
    // stdin closed at once: fm serve does not read it (it served with stdin at /dev/null), but an fm whose
    // license is not agreed asks on stdin and would wait there for ever; at EOF it disagrees and exits 69.
    try {
      child.end()
    } catch {}
    // Output is not read: fm serve's lines can carry nothing FM needs, and nothing it logs may reach our log.
    check()
  }

  function onExit(child, dir, exit) {
    removeDir(dir)
    if (s.child !== child) return
    // A child killed because a request timed out keeps that reason through its exit (read before it is cleared).
    const why = s.retiring === child ? 'restarting: a request timed out' : 'restarting'
    s.retiring = null
    const upFor = clock.now() - s.spawnedAt
    Object.assign(s, { child: null, dir: null, socket: null, lastExit: { code: exit && exit.code, signal: exit && exit.signal } })
    if (s.stopped) return
    if (exit && exit.code === LICENSE_EXIT) {
      set('license', 'the fm license is not agreed: run sudo fm license')
      return later(T.recheck, spawn)
    }
    s.restarts++
    s.backoff = upFor >= T.resetAfter || s.backoff === 0 ? T.restartMin : Math.min(s.backoff * 2, T.restartMax)
    set('starting', why)
    later(s.backoff, spawn)
  }

  /** One health check, then the next one scheduled by the cadence. */
  async function check() {
    // A retiring child (killed, its exit not seen yet) is never checked or made ready again.
    if (s.stopped || !s.child || s.checkingChild === s.child || s.retiring === s.child) return
    const child = s.child
    s.checkingChild = child
    let next = null
    let killed = false
    try {
      const r = await request(s.socket, { method: 'GET', path: '/health', timeoutMs: T.healthMs, clock })
      if (s.child !== child || s.stopped || s.retiring === child) return
      s.connected = true
      s.fails = 0
      const models = isObj(r.json) ? own(r.json, 'models') : null
      const sys = Array.isArray(models) ? models.find((m) => isObj(m) && own(m, 'name') === 'system') : null
      if (r.status === 200 && sys && own(sys, 'available') === true) set('ready')
      else set('notReady', short(sys && own(sys, 'reason')) || `health answered ${r.status}`)
    } catch (e) {
      if (s.child !== child || s.stopped || s.retiring === child) return
      if (!s.connected && clock.now() - s.spawnedAt >= T.noSocketAfter) {
        // fm serve runs on without a socket when it cannot make one (a too-long path): kill it, the exit restarts it.
        set('starting', 'no socket')
        killed = true
        child.kill()
        return
      }
      if (s.state === 'ready') set('starting', 'not answering')
      if (s.connected && ++s.fails >= T.failedChecks) {
        // Wedged: it answered before and now answers nothing. The exit restarts it with the backoff.
        set('starting', 'not answering')
        log.warn(`fm: no answer to ${s.fails} health checks in a row: restarting it`)
        killed = true
        child.kill()
        return
      }
    } finally {
      if (s.checkingChild === child) s.checkingChild = null
      if (s.child === child && !s.stopped && !killed && s.retiring !== child) {
        const early = clock.now() - s.spawnedAt < T.earlyFor || !s.connected || s.fails > 0
        next = early ? T.earlyEvery : T.lateEvery
        later(next, check)
      }
    }
  }

  return {
    /** Start the child (once; later calls do nothing). */
    start() {
      if (s.started || s.stopped) return
      s.started = true
      if (!opts.processes || typeof opts.processes !== 'object' || typeof opts.processes.spawn !== 'function') {
        return set('noProcesses', 'this app has no ctx.processes (update cc-cockpit)')
      }
      for (const b of bases) sweep(b, pid)
      spawn()
    },
    /** A request failed on the socket: look again now instead of at the next tick. */
    trouble() {
      if (s.state === 'ready') set('starting', 'not answering')
      if (s.child) {
        clock.clearTimeout(s.timer)
        s.timer = null
        void check()
      }
    },
    /** A request timed out: fm serve stays wedged after one (measured), so kill it; the exit restarts it. */
    restart() {
      // Once per child: a second call while the first kill's exit is pending does nothing.
      if (!s.child || s.stopped || s.retiring === s.child) return
      const child = s.child
      s.retiring = child
      clock.clearTimeout(s.timer)
      s.timer = null
      set('starting', 'restarting: a request timed out')
      log.warn('fm: a request timed out: restarting fm serve')
      try {
        child.kill()
      } catch {}
    },
    ready: () => s.state === 'ready',
    get socket() {
      return s.socket
    },
    status: () => ({ state: s.state, reason: s.reason, pid: s.child ? s.child.pid : null, restarts: s.restarts }),
    stop() {
      s.stopped = true
      clock.clearTimeout(s.timer)
      const { child, dir } = s
      s.child = null
      s.dir = null
      if (child) {
        try {
          child.kill()
        } catch {}
      }
      removeDir(dir)
    },
  }
}

module.exports = { createServe, sweep, socketBase, SOCKET_MAX, T, LICENSE_EXIT }
