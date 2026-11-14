---
name: sidekick-browser-debugging
parent: sidekick-use
description: "Not recommended. Driving a person's own signed-in Chrome or Brave from their paired computer's shell, with Playwright over the browser's own remote debugging: Chrome's chrome://inspect setting and Playwright's CLI; Brave's brave://inspect setting and its DevToolsActivePort file, or Brave's launch flag, which asks no Allow; and what to do when it is refused, off or stale. Load only when they want their own browser driven and will not install the Sidekick extension."
tier: deferred
tags: [sidekick, browser, remote-debugging, debugging, devtools, cdp, playwright, chrome, brave, edge, inspect, devtoolsactiveport, connectovercdp, my-browser, signed-in, profile, not-recommended]
metadata:
  player-one:
    emoji: "🔓"
disable-model-invocation: true
---

# Their own browser over remote debugging (not recommended)

This drives the browser a person already uses, signed in as them, from their paired computer: Playwright runs in their shell and talks to the browser over its own remote debugging. It works in Chrome and in Brave, each in its own way, below. **Recommend the Sidekick extension instead** (`sidekick-setup`, The browser extension), and come here only when they want their own browser and will not install it.

Say why before they turn anything on. The extension puts Sidekick between you and the page: secrets masked, the sites they never let Player One see, their access ticks, Stop. Remote debugging has none of that. What stands in front of it is only what the browser asks: they turn it on in the browser, and the browser asks them to **Allow** each connection. Once allowed, the connection reads and does anything in any tab, every site they are signed into included. The `oc_browser` tool, `find`, `steps` and `goal` do not reach a browser this way: you write Playwright yourself, in short scripts through `exec`.

If they ask why Player One cannot simply use their browser: it is the browser protecting them, not a limit Player One chose. A program that could drive their browser would have every account in it, so browsers let one in only when the person turns it on and allows it.

## Before either

- **Full access** on the computer, because it runs in their shell. The browser's Allow is asked for as well, never instead.
- **The newest Playwright**, in a folder of its own: `npm i playwright@latest`. No browser download is needed, because it drives theirs. It needs Node: if `node --version` finds none, ask before installing it (`winget install OpenJS.NodeJS.LTS` on Windows, the installer from nodejs.org on a Mac).
- **One connection per burst.** Through the browser's setting, each new connection makes them press Allow again, so do a run of tab actions over one approved connection: one script, or one Playwright CLI session, never a connection per step.
- **Their tabs are theirs.** Open a tab of your own for the work. Never print a list of their tabs' full addresses, because an address can carry a session token: titles and hosts are enough to say which tab you mean. Disconnect at the end without closing the browser.
- **When the work is done,** ask them to turn the setting off again.

## Chrome (and Edge)

Chrome 144 and later.

1. They open `chrome://inspect/#remote-debugging` (in Edge, `edge://inspect/#remote-debugging`) and tick **Allow remote debugging for this browser instance**. No flag and no restart: it is the everyday profile, as it stands.
2. Attach with Playwright's CLI, which reads where Chrome is listening for you: `npx playwright cli attach --cdp=chrome` (`--cdp=msedge` for Edge; it also names `chrome-beta`, `chrome-dev`, `chrome-canary` and the Edge equivalents). Chrome asks them to **Allow**, and shows "Chrome is currently controlled by automated test software" while you are attached.
3. The session lives between commands, so one Allow covers the burst: `npx playwright cli -s=chrome tab-list`, `tab-new <url>`, `tab-select <n>`.
4. `npx playwright cli -s=chrome detach` at the end. It leaves Chrome and its tabs open.

Chrome has to be allowed again in every new browser session. The `--remote-debugging-port` flag does nothing on Chrome's everyday profile since version 136, so do not offer it for Chrome.

## Brave

Two ways, both verified on Brave 157 on 2026-11-14 on the everyday profile. The trade between them is the Allow. **The setting** asks them to allow every new connection, which is the safer way and the one for a single task. **The launch flag** never asks, which is what makes a long or repeated run bearable, and is also its risk: while it is on, any program on the computer can take full control of the browser without anyone being asked. Set out both, and let them choose.

### The setting

1. They open `brave://inspect/#remote-debugging` and tick **Allow remote debugging for this browser instance**. No flag and no restart.
2. Brave writes where it is listening to a file in its user data folder, `DevToolsActivePort`: on Windows `%LOCALAPPDATA%\BraveSoftware\Brave-Browser\User Data\DevToolsActivePort`, on a Mac `~/Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort`. It has two lines, a port and a path beginning `/devtools/browser/`.
3. In the script, read that file afresh for every connection. Never hard-code the address, never log it and never put it in your reply. Join the two lines as `ws://127.0.0.1:<port><path>` and connect with `chromium.connectOverCDP(<that address>)`. Brave asks them to **Allow**.
4. Work through `browser.contexts()[0]`: `newPage()`, `page.goto(...)`, `page.bringToFront()` to switch to a tab. Then `browser.close()`, which disconnects Playwright and leaves Brave open.

Do not use `npx playwright cli attach --cdp=brave`: the CLI does not know `brave` as a browser and reads it as a broken address. Do not test `http://127.0.0.1:<port>/json/version` either: it answers 404 in this mode, and that does not mean the address in the file is unusable.

### The launch flag: no Allow to press

1. Brave accepts `--remote-debugging-port=9222` on its launch command, the everyday profile included. They quit Brave completely, every window, and start it with the flag: on Windows, appended to the shortcut's **Target** (right-click the shortcut, **Properties**); on a Mac, `open -a "Brave Browser" --args --remote-debugging-port=9222`. Change their shortcut only when they ask you to.
2. Here the port answers over HTTP: `http://127.0.0.1:9222/json/version` answering is the check that it took. Attach with `npx playwright cli attach --cdp=http://localhost:9222` and the session commands as for Chrome, or `chromium.connectOverCDP("http://127.0.0.1:9222")` from a script. No Allow is asked for and no banner shows, so every connection goes straight in.
3. Say the cost before they turn it on: while the flag is on, **any program on the computer**, not only Player One, can drive the browser and every site they are signed into, without asking. When the long run is over, ask them whether to take the flag off again, and never leave one in place they did not ask for. Brave is built on Chrome's code and may one day ignore the flag on the everyday profile as Chrome does since version 136, so check the port answers each time rather than assume it.

## When it does not work

| What happens | What it means | What to do |
|---|---|---|
| They press **Deny**, or the Allow is never answered | Their answer | Stop the work. Do not connect again to ask again; say what it was for and leave it with them. |
| No `DevToolsActivePort` file, or Chrome's attach finds nothing | The setting is off, or the browser is not running | Ask them to turn it on as above. |
| The address in the file refuses the connection | The file is left over from before the browser restarted, or the setting was turned off since | Read the file again. If it still refuses, the setting has to be turned on again for this browser session. |
| `/json/version` answers 404 | Normal through the browser's setting | Connect by the address in the file. With Brave's launch flag it answers, so a 404 there means the flag did not take. |
