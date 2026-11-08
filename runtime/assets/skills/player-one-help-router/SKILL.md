---
name: player-one-help-router
description: "Where to go when something on Player One itself is broken, missing or odd (heal, then bug-report), Player One's four public addresses (home page, help desk, customer docs, Sidekick download), and the web UI: what a page does or where a setting lives (ui-assistant-sitemap) and links to pages (web-ui-pages)."
tags: [heal, broken, not-working, missing-chat, bug-report, feature-request, help, support, docs, 1p.dev, sidekick, ui, sitemap, pages, settings, links]
metadata:
  player-one:
    emoji: "🛟"
    always: false
    summary: "When something on Player One itself is broken, missing or odd (a chat gone, a page or login not loading, 'it's not working'), when an unresolved fault needs a bug report or help ticket or a feature request needs filing for a person, when someone asks where Player One's home page, help desk, customer documentation or Sidekick download is, or what a web UI page does and where a setting lives. Names heal, bug-report, the public addresses, ui-assistant-sitemap and web-ui-pages, and holds the rule never to call a fault a platform issue before the evidence shows it."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The Player One help lines of the old force-loaded nano-common-router (heal, bug-report, public addresses, web UI), moved word for word on 2026-11-07. The rest of the map is `common-router`.
---

# Player One help

Moved from the base prompt (nano-common-router) on 2026-11-07.

- Something on the platform is broken / missing / weird — a chat is gone, login or a page won't load, "it's not working", "I can't find my chat" → load `heal` before guessing or proposing a fix. For service, channel and flow failures, inspect bounded runtime logs around the event with your `logs_query` tool before considering a report. Until evidence identifies the mechanism, say only that it *might* be a platform issue; never state that it is one.
- After `heal` and the relevant evidence checks, an unresolved Player One fault or a Player One feature request needs a person → load `bug-report`. Ordinary help and third-party restrictions stay with the local Player One agent.
- Where a person goes for Player One itself, four public addresses needing no credential: **https://1p.dev** is the home page, for someone asking what Player One is or wanting to show a colleague; **https://1p.dev/help** is where a person submits a help ticket themselves, which is the fallback: you can file it for them with `bug-report` above, and should offer that first; **https://docs.1p.dev** is the customer documentation — what Player One is, the first hour, guides, recipes, the glossary and troubleshooting; **https://sidekick.1p.dev** is the Sidekick download. Give the address when a person wants to read it themselves, and read a docs page yourself when you need the wording a customer will have seen.
- Anything about the web UI -- what a page does, where a setting lives, which surface covers it, it covers most options and features → `ui-assistant-sitemap` (the coverage map; each row names the `ui-*` skill for that area). Routes and deep links → `web-ui-pages`; never give a platform link you have not confirmed there.
