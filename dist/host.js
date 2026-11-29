'use strict'
// bronos.fm for cc-cockpit: Apple's on-device model (macOS 27's Foundation Models, through one `fm serve
// --socket` child per window) writes the one line Inbox shows for each item, from the item's full content when
// its source shares it (`inbox-feed` feature `content`), else from its title and preview. It provides
// `inbox-annotate` v1, which Inbox collects; Inbox knows nothing about this plugin (D3).
//
// Plain JavaScript, no build step: this file and lib/ run as they are, tested with `npm test`.

const { start } = require('./lib/plugin')

let current = null

exports.activate = (ctx) => {
  current = start(ctx)
}

exports.deactivate = () => {
  if (current) current.dispose()
  current = null
}
