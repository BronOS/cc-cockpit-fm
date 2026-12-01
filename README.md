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
  start, then every 5 minutes; after a failed check the next one comes 2 s later). A child that exits restarts
  after 2 s, doubling to 5 minutes; one that answered before and then fails 3 checks in a row (wedged) is killed
  and restarted the same way. A chat request that times out gets a health check at once, never a restart: the
  model runs in macOS's inference service, one generation at a time for the whole Mac, and a closed connection or a
  killed fm serve does not stop a generation (measured: the model stayed hung 12 minutes after a restart). Socket folders of
  windows that are gone are swept at start: real folders owned by you only, never a link or another user's.
- **No Inbox, no work**: nothing starts until a collector calls `snapshot()` of `inbox-annotate`. That call is
  remembered in the project's storage ("armed") as 3 lives, so after a reload FM starts at once and sends Inbox a
  full `sync` (the app may merge a reload's leave and join, and Inbox then never asks the new instance). Each start
  without a `snapshot()` uses a life; with none left FM waits for a `snapshot()` again, so a project whose Inbox
  is gone stops reading full items after 3 starts.
- **The queue**: every source's items (its `snapshot()` on join, then `item`, `gone`, `sync`), newest first, one
  model request at a time. A newer rev replaces a queued one; `gone`, an item missing from an ok `sync` and a
  source leaving clear the line.
- **The request**: `POST /v1/chat/completions` with `"model": "system"`, `"stream": false`, temperature 0,
  `max_completion_tokens: 120` (fm serve ignores `max_tokens`) and a JSON schema `{ needsReply, line }` with
  `x-order` putting `needsReply` first; up to 4 pictures as `data:` URLs. Text is cut to about 6K tokens, estimated
  at 2 characters a token (measured: English 5, Russian 3.1, links and hex 1.7): the thread's opening (at most a
  quarter), then the newest messages, the newest one whole. A context overflow is asked once more with half the
  text. The 30 s deadline is room to queue behind other users of the model (other windows, `fm respond`): a capped
  answer takes 1 to 3 s.
- **Runaways**: on some items the model writes a field and never moves on to the next one (measured on macOS
  27.2.1, independent of temperature, the same every time for a given prompt). Uncapped it runs about 3 minutes,
  ends in the context-size error and blocks the Mac's on-device model meanwhile; with free text first it hit a
  thread with "tomorrow" and a Georgian sender. The cap ends one in about 2 s as an HTTP 200 with fields cut or
  missing (the field being written is left out with the ones after it), and the boolean first leaves only the line to
  run away in. An answer at the cap (`usage.completion_tokens`) or missing a field is never a line: a content item goes to title + preview at once, a title + preview one is
  "no line" (`runaway`) for that rev. Never asked again as it was, since it would run away again.
- **The answer**: the line cut to 200 characters and one line, with zero-width and direction characters taken
  out; `needsReply: true` adds the label `needs-reply` (usable in Inbox rules). A guardrail, a refusal, an empty
  answer or unreadable message content is "no line" for that rev and never asked again. Other errors (a 200 with no
  usable choice, an answer over 1 MiB included) are retried at 1, 5 and 30 minutes; content that keeps failing
  falls back to title and preview. A request that times out holds this window's requests for 1 minute, doubling to 5
  while they keep timing out (an answer ends the streak): the abandoned generation still runs, and more requests
  would only queue behind it. It also counts against the item: retried at 1 minute behind the other items, the
  second moves a content item to title + preview at once, and a preview request that times out twice is "no line"
  (`timeout`) for that rev, so one item never holds the queue. Paused is checked right before every request.
- **Dates**: the model sees no date or time at all (headers are the sender and `(you)` only), and never today's
  date: a cached line would be right only on the day it was made. Measured on macOS 27.2.1, the model cannot count
  days, and with stamps in the headers it copied one as a deadline. It is told to keep the sender's own words for
  days and dates ("this Friday", "the 3rd") but never write today, tomorrow or yesterday. Whatever today, tonight,
  tomorrow or yesterday (or the Russian сегодня, завтра, послезавтра, вчера) it still writes, FM replaces with the
  real date, counted in the Mac's time zone from the newest message's time (a no-content item's own time):
  "by Tue 1 Dec", "Mon 30 Nov evening". With no time to count from, the word is left as written. The word may have
  come from an earlier message in a thread; it is still counted from the newest one.
- **Sender names** in Cyrillic or Greek go to the model in Latin letters by a fixed table (Олег as Oleg, Дмитрий
  Орлов as Dmitrii Orlov, Νίκος as Nikos), and each such word in the line is put back as written, so a shortened
  name ("Dmitrii") comes back too. A word the item already holds in Latin (another sender called Oleg) is not put
  back alone, and stays readable Latin. Japanese kana and Thai names go as written (measured: the model writes
  them as given). Chinese and kanji names keep a placeholder: raw, they hang the model when the text is Russian. Names in other non-Latin scripts go as "Sender A", "Sender B" and are put back whole. Measured on macOS 27.2.1: asked to start its line with a Cyrillic, Greek, Georgian or Devanagari name
  under the JSON schema, the model never answers (Latin names answer in about 1 s). Those hangs were measured with the
  line generated first and no cap, and are probably the runaway above (the Georgian case answers with `needsReply`
  first); whether the table and placeholders are still needed has not been measured again.
- **Content**: each part is cut to 10,000 characters, then the thread to 50,000 (the oldest parts go, never the
  first or the newest). A source with nothing to read (`parts: []`) gets its line from title + preview at once;
  with pictures that line still counts as content (the model saw them), so turning the source's sharing off
  clears it like any content line. `content` calls to one source are spaced 2 s apart (the sources allow 30 a
  minute). Pictures are checked at both ends (a truncated one is dropped alone).
- **The cache** is app-wide (`ctx.appStorage`): a line per (source, id) with the rev it was made for, the newest
  5,000 kept. A second window uses it without asking the model, and windows claim an item before asking so two
  windows do not ask for the same one; a lost race costs one duplicate request, never a wrong line. Each entry
  keeps the version of the prompt that made it: a line from an older FM (0.1.0 stored none) is asked again once,
  the first time its item is worked, and overwritten; nothing else changes.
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
| `model.state` | `idle` (no collector has asked: no Inbox in this window), `starting` (spawned or restarting, not yet answering), `ready`, `notReady` (fm serve answers but the model is not available), `license` (fm exited 69: run `sudo fm license`), `noFm` (`fm` cannot run here), `noProcesses` (an app without `ctx.processes`), `error` (no socket folder could be made, or the host refused the spawn for another reason: tried again in 5 minutes) |
| `model.reason` | why, one line, or null: macOS's reason from `/health` (`assetIsNotReady`), `restarting`, `no socket`, `not answering` (a check failed; three in a row restart a child that answered before), `this plugin runs too many processes`, `the host refused to start fm serve` |
| `model.pid` | the `fm serve` child's pid, or null when none runs |
| `model.restarts` | restarts after an exit since this window started |
| `paused` | the Paused setting |
| `collected` | a collector called `snapshot()`, or FM started armed (a collector asked in this project lately) |
| `items` | items this window's feeds hold |
| `annotations` | lines this window shows now (current rev, a fitting basis) |
| `queue` | items waiting for a cache read or a model request |
| `heldMs` | how long requests stay held after a timeout, 0 when they are not |
| `cacheLines` | entries in the app-wide cache (all windows), from the last count; null before the first |
| `counters.requests` | model requests sent (an overflow retry counts twice) |
| `counters.cacheHits` | items answered from the cache without a request |
| `counters.lines.content`, `.preview` | lines made from full content, from title + preview |
| `counters.noLine.<why>` | answers that made no line, final for that rev: `guardrail`, `refusal`, `filter` (content filter), `empty`, `bad` (unreadable), `overflow` (still too long at half), `runaway` (title + preview ran to the token cap), `timeout` (title + preview timed out twice) |
| `counters.contentNulls` | `content` calls that gave nothing usable (null, a failure, a wrong rev) |
| `counters.overflowRetries` | requests asked again with half the text |
| `counters.claimsLost` | items another window was already asking for |
| `lastError` | null, or `{ category, code, at }`: `category` is `socket`, `timeout`, `runaway` (an answer at the token cap), `http` (with `code`, the HTTP status; 200 for an answer with no usable choice), `tooBig` (an answer over 1 MiB), `content`, `contentTimeout`, `cache` or `internal`; `at` in ms. Never fm's own text |

Counters count since this window's FM started.

## Privacy

Item text, pictures and lines go only to the local model through the socket and into the app-wide cache (lines,
not item text). Logs and `ccc fm status` carry counts, states and error categories, never item text, a line, a
picture or the model's own error text. A failed call of another plugin is logged as a fixed word ("failed",
"timed out"), never its message, and the reason `/health` gives is shown in `ccc fm status` only, never logged.

## Known limits

- **A SIGKILLed window can leave `fm serve` running.** The child leads its own process group, and the host kills
  the group when FM stops, when the host stops and when it crashes (its exit handler), but nothing runs on a
  SIGKILL of the host. `ctx.processes` notes that such a child gets EOF on stdin; `fm serve` does not stop on it
  (FM closes its stdin at once anyway, for the license prompt). The next start's sweep removes the orphan's
  socket folder, so nobody can reach it, but not the process: `pkill -f 'fm serve --socket'` ends it. Read from
  the host's code (`src/host/shutdown.ts`), not run.
- **A request that hangs costs 30 s and a hold of at least a minute**; nothing can stop the generation behind it,
  and another client's uncapped runaway (an older FM in another window, `fm respond`) blocks the model for about 3
  minutes. Some items run away whatever FM does (measured before the cap: a Russian preview with "Ivan Petrov" or
  "Dmitrii Orlov", not with "Dmitry Orlov" or "John Smith"); not measured again with `needsReply` first and the
  cap, they should end in seconds, as a line or as `noLine.runaway`. The model may shorten a placeholder ("A" for "Sender A"), which then
  stays in the line.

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
