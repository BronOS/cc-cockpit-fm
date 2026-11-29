# FM for cc-cockpit

`bronos.fm` runs Apple's on-device model (macOS 27's Foundation Models, `/usr/bin/fm`) to write the one line
the Inbox plugin (`bronos.inbox`) shows for each item: what the sender wants from you, or what happened. It reads
the item's full content (text and pictures) when its source shares it, else its title and preview. Local and free:
nothing leaves the Mac, no account, no paid call.

Inbox knows nothing about this plugin. FM provides the `inbox-annotate` v1 service that Inbox collects;
installing FM brings the lines, and pausing, disabling or removing it brings back the plain previews.

Plain JavaScript, no build step. `npm test` runs the unit tests (node:test, no dependencies, no real `fm`).

## Needs

- macOS 27 with Apple Intelligence on and a supported Siri language. The model is ready some minutes after that;
  until then FM waits quietly (`ccc fm status` says why).
- The `fm` license agreed once per Mac: `sudo fm license`. Without it `fm` exits 69 and FM checks again every
  5 minutes.
- Inbox and at least one source (`inbox-feed` v2). A source that offers the `content` feature (Gmail, Chat,
  Jira, with their "Let other plugins read full items" setting on) gets lines from the whole thread; the others get
  lines from title and preview.
- On Linux, in server mode or on an older macOS there is no `fm`: FM stays idle and the rows stay as they are.

## How it works

- **One `fm serve --socket` child per window** (`ctx.processes`, argv only), on a unix socket in a private 0700
  folder under `$TMPDIR` (or `/tmp` when that path would pass macOS's 104-byte cap). Never a TCP port: fm serve
  has no sign-in. Ready once `GET /health` reports the `system` model available (every 2 s for 30 s after a
  start, then every 5 minutes). A child that exits restarts after 2 s, doubling to 5 minutes.
- **No Inbox, no work**: nothing starts until a collector calls `snapshot()` of `inbox-annotate`. That first call
  is remembered in the project's storage ("armed"), so after a reload FM starts at once and sends Inbox a full
  `sync` (the app may merge a reload's leave and join, and Inbox then never asks the new instance).
- **The queue**: every source's items (its `snapshot()` on join, then `item`, `gone`, `sync`), newest first, one
  model request at a time. A newer rev replaces a queued one; `gone`, an item missing from an ok `sync` and a
  source leaving clear the line.
- **The request**: `POST /v1/chat/completions` with `"model": "system"`, `"stream": false`, temperature 0 and a
  JSON schema `{ line, needsReply }`; up to 4 pictures as `data:` URLs. Text is cut to about 6K tokens, estimated
  at 2 characters a token (measured: English 5, Russian 3.1, links and hex 1.7): the thread's opening (at most a
  quarter), then the newest messages, the newest one whole. A context overflow is asked once more with half the
  text.
- **The answer**: the line cut to 200 characters and one line; `needsReply: true` adds the label `needs-reply`
  (usable in Inbox rules). A guardrail, a refusal, an empty or unreadable answer is "no line" for that rev and never
  asked again. Other errors are retried at 1, 5 and 30 minutes; content that keeps failing falls back to title and
  preview. A source with nothing to read (`parts: []`) gets its line from title + preview at once. `content` calls
  to one source are spaced 2 s apart (the sources allow 30 a minute). Pictures are checked at both ends (a
  truncated one is dropped alone).
- **The cache** is app-wide (`ctx.appStorage`): a line per (source, id) with the rev it was made for, the newest
  5,000 kept. A second window uses it without asking the model, and windows claim an item before asking so two
  windows do not ask for the same one; a lost race costs one duplicate request, never a wrong line.
- **Paused** (the one setting, app-wide): no requests and no lines shown; unpausing shows the cached lines again.

A first run over a few hundred items keeps the model busy for 10 to 15 minutes, once.

## `ccc fm`

```
ccc fm [status] [--json]   the model's state, Paused, this window's queue, the cache, counters, the last error
ccc fm help
```

Status is this window's, from memory: it never waits on the model.

### `ccc fm status --json`

| Key | Meaning |
|---|---|
| `model.state` | `idle` (no collector has asked: no Inbox in this window), `starting` (spawned or restarting, not yet answering), `ready`, `notReady` (fm serve answers but the model is not available), `license` (fm exited 69: run `sudo fm license`), `noFm` (`fm` cannot run here), `noProcesses` (an app without `ctx.processes`), `error` (no socket folder could be made) |
| `model.reason` | why, one line, or null: macOS's reason from `/health` (`assetIsNotReady`), `restarting`, `no socket`, `not answering` |
| `model.pid` | the `fm serve` child's pid, or null when none runs |
| `model.restarts` | restarts after an exit since this window started |
| `paused` | the Paused setting |
| `collected` | a collector called `snapshot()`, or FM started armed (a collector asked in this project before) |
| `items` | items this window's feeds hold |
| `annotations` | lines this window shows now (current rev, a fitting basis) |
| `queue` | items waiting for a cache read or a model request |
| `cacheLines` | entries in the app-wide cache (all windows), from the last count; null before the first |
| `counters.requests` | model requests sent (an overflow retry counts twice) |
| `counters.cacheHits` | items answered from the cache without a request |
| `counters.lines.content`, `.preview` | lines made from full content, from title + preview |
| `counters.noLine.<why>` | answers that made no line, final for that rev: `guardrail`, `refusal`, `filter` (content filter), `empty`, `bad` (unreadable), `overflow` (still too long at half) |
| `counters.contentNulls` | `content` calls that gave nothing usable (null, a failure, a wrong rev) |
| `counters.overflowRetries` | requests asked again with half the text |
| `counters.claimsLost` | items another window was already asking for |
| `lastError` | null, or `{ category, code, at }`: `category` is `socket`, `timeout`, `http` (with `code`, the HTTP status), `content`, `contentTimeout`, `cache` or `internal`; `at` in ms. Never fm's own text |

Counters count since this window's FM started.

## Privacy

Item text, pictures and lines go only to the local model through the socket and into the app-wide cache (lines,
not item text). Logs and `ccc fm status` carry counts, states and error categories, never item text, a line, a
picture or the model's own error text.

## Tests

`npm test`. The fakes (`test/helpers.js`): a scripted `fm serve` (a real HTTP server on the unix socket the plugin
names, started through a fake `ctx.processes`), feed providers, a fake clock (no test sleeps) and an `appStorage`
shared by two simulated windows. The answer shapes are the real ones `fm serve` gave on macOS 27.2.1.

## Files

- `dist/host.js`: activate and deactivate; `dist/lib/plugin.js` wires ctx to the rest.
- `dist/lib/serve.js` the child and its health, `http.js` HTTP over the socket, `engine.js` the queue and the
  annotations, `content.js` the check of a source's content, `prompt.js` the cut, the request and the answer
  (the instructions live in one constant there), `cache.js` the cache and the claims, `cli.js` `ccc fm`.
- `dist/lib/feed.js` and `dist/lib/sources.js` are copies of Inbox's feed checks and feed store, so FM reads the
  feeds the way Inbox does (see their headers for FM's changes).

## License

MIT
