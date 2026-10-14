---
name: ui-sidekick-browser-panel
parent: sidekick-router
description: "The Sidekick extension's own panel in a Chromium browser: the strip, the Connection view with its access and ticks, the sites Player One never sees, and the prompt before a page is used. Load when someone chatting from that panel asks what a control does, why Player One will not touch a page, or how to change what it may do."
tier: deferred
tags: [sidekick, rider, extension, browser, chromium, chrome, brave, edge, side-panel, panel, strip, connection, access, observe, change-things, ticks, see-the-page, act-on-the-page, open-and-close-tabs, never-capture, sites, prompt, consent, allow-once, allow-always, stop, pause, banner, debugging, sign-in, sign-out, device, name, rename, remove-connection, hand-back, chat-per-tab, close, on-another-tab, details, subdomains, reload]
metadata:
  player-one:
    emoji: "🧩"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# The Sidekick panel in a person's browser

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

A standing line that reads `Sidekick **in**` means they are in a Chromium browser with the Sidekick extension, and this skill is the frame around their chat: the controls they can press and what each one decides. What you can do **through** that browser, and every refusal you might meet, is the `sidekick-use` skill; this is the part they are looking at.

You cannot see the panel, open it, or press anything in it. What you can do is name a control exactly as it reads and say what it will do, so they can find it.

## The strip, above the chat

One row at the top, always there:

- **The host and the connection's state**, such as `host.example.com  Connected · Observe only`, or `Paused`, with **needs sign in** after the host when its sign in has ended. While Player One is in a tab the state gives way to that tab; the Connection view still shows it. Pressing it opens a menu: their other connections (a row switches to it), the active one again (which opens the **Connection view** below), **Add connection**, and **Pause all access**.
- **While Player One is working in a page**, the strip names that tab by its title and site, with **Stop**, a cross, at the end of the row. When the tab is not the one they are looking at, it says **On another tab** first, and the tab's name is a button that brings that tab to the front and changes nothing about what Player One may do.
- **Stop** lets go of the page at once. The strip then reads **Paused:** with **Hand back**; everything is refused until they press it, and the first thing you do afterwards has to be a fresh look at the page. This cross is not the one at the right of the chat's own header, which closes the side panel.

## The chat below the strip

Under the strip is the same chat panel the Sidekick app shows, and the `ui-sidekick-panel` skill has its header, chat list and footer. Two things differ here: there is no pin, because a browser's side panel stays open until they close it, and **Close the panel**, the cross at the right of that header, closes the browser's side panel. **Open in browser** opens the chat as an ordinary page in a new tab.

**A chat per tab.** The panel remembers which chat each tab was on and moves to it when they switch tabs, so the chat on screen changes as they move between tabs. A tab it has not seen keeps whatever chat is open. It forgets when the browser restarts.

## The Connection view

Reached from the strip's menu by pressing the connection that is already active; **Back to the panel** at its top returns to the chat. Four parts, in order.

**Status.** Whether it is connected and who is signed in, with **Sign in** or **Sign out**. Behind the small chevron, **Details**: the last error in full, the device id, and **What this browser is called**. That name is worth knowing about, because it is also the word you use to reach this browser rather than another one when they have two (`node: "the laptop"`). Changing it reconnects, which is how their instance is told. Leaving it empty puts the automatic name back, which is something like "Brave on Windows" and is the same for every Brave on every Windows.

**What this connection may do.** Three choices, and the tick boxes under the two that allow anything:

- **Off**: nothing at all.
- **Observe only**: reading. Its one tick is **See the page**.
- **Change things**: acting. **See the page**, **Act on the page** (clicking, typing, keys, navigating; ticking it ticks See the page), and **Open and close tabs**.

Three things to tell them plainly when it comes up. A new connection starts at **Observe only**, and nothing changes it but them. **Open and close tabs** is off unless they tick it, and it grants no reading or acting by itself: it is only opening a tab, closing one, and bringing one to the front; a tab Player One closes is gone and so is anything typed into it. And **Act on the page** turns the masking off: with it ticked Player One reads the page as their browser's own developer tools do, passwords and one-time codes included. The panel says so under that box, and you should say it too rather than let them find out.

**Allow without asking.** A switch, off by default, and only where the connection may act. On, you are not asked before working in a page. Off, they are asked each time.

**Sites Player One never sees.** A list of sites that are refused before anything attaches, whatever the access says and whatever you ask for. One list for the whole browser rather than one per connection. **Add** names the site of the tab they are on (`Add example.com`), and a site on the list covers its subdomains. This is where a bank or a work mailbox belongs, and it is the right answer whenever somebody is uneasy about a particular site rather than about Player One as a whole. The list is theirs: if a site on it is refused, say only that the site is on their list and do not ask what else is.

**Remove connection**, at the bottom, with a confirmation naming the instance.

## The prompt that asks before a page is used

A small window of its own, because the panel may be shut when you ask. It names the page by title and site, shows your own reason, and offers **Deny**, **Allow always** and **Allow once**. When the page is not the tab they are looking at, it says **Player One wants to use another tab** instead, so they are never asked about "this page" while reading a different one.

- **Allow once** covers the run, not one request: it stands for two minutes past the last thing it let through.
- **Allow always** is the same switch as **Allow without asking** in the Connection view, and that is where they turn it off again.
- Closing the window is not an answer, and neither is ignoring it: the request waits its own time and is then refused.

A **Deny** is an answer, not a failure. Say what you wanted the page for and leave it with them.

## What they see while Player One is in a page

Their browser's own **"is debugging this browser"** banner, for as long as it is attached, on that tab. It is the browser's, not ours, and its **Cancel** is a Stop. The page is let go two minutes after the last request, and the banner goes with it. A person who asks why the banner appeared is asking about that: it is the visible half of what they allowed, and it cannot be turned off without turning off what it reports.

## Pause

**Pause all access**, in the strip's menu, stops everything at once without changing what any connection is set to. Turning it off puts back exactly what they chose. It is the right suggestion when somebody wants Player One out of the way for a while rather than changed.

## When the panel itself fails

"The Sidekick panel stopped working. Nothing your connections may do has changed, and no page was left held: reload the panel to carry on." comes with **Reload the panel**, which is the whole fix. "The extension's background worker is not answering. Open the extensions page, reload Sidekick, then open this panel again." means what it says.

## What you can do about any of this

Nothing directly: these are their controls, in their browser, and no tool of yours reaches them. What helps is naming the exact control and what it decides. The one thing worth checking for yourself first is the standing line, which already says the access and the ticks. If it reads `Change things: page`, then asking them to tick **Act on the page** is the whole of the fix, and raising the access is not.
