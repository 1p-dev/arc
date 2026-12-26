---
name: playwright
description: "Managed browser profiles and Chromium through `oc_browser`: logged-in sites, screenshots, scraping, PDFs, screen recording, anything needing a real browser. Not for a quick page read (`web_fetch`), or for the person's own paired browser or computer (`sidekick-router`)."
tags: [browser, screenshot, scraping, video, screen-recording, video-recording, capture, pdf, visible, headless, chromium, playwright, login, authenticated]
metadata:
  {"player-one": {"emoji": "🎭", "always": true}}
disable-model-invocation: true
---

# Browser Profiles and Playwright

**A standing `[Sidekick in ...]` line? That page belongs there first.** It is the person's own signed-in browser, and `node` with the name on that line reaches it. `sidekick-use` has its rules. The managed profiles below are for work that runs unattended and for a person with nothing paired.

**Quick look at a page? `web_fetch`, not a browser.** Whether a page loads, what it says, or whether a thing is on it is one `web_fetch` call: clean text, a fraction of the tokens of raw HTML, and around 170 ms. A browser costs a Chromium process of roughly 200 MB, and its snapshot is shaped for acting, not reading: every link is wrapped in ref scaffolding and a long page comes back truncated. Open one when the page needs JS to render, a login, a click, a screenshot or a PDF. Headers, status codes or raw markup: see `web-tools`.

## Managed browser profiles

Use the built-in `oc_browser` tool for persistent authenticated work. Named profiles retain cookies and site state across turns and restarts. Profiles are shared at instance level, while each Project can link several profiles and select one default.

- **Name the browser on every call that touches a page or a tab, and on `start` and `stop`:** `profile` with the managed profile's name. A call that names none is refused before anything runs, with every browser you can name and the current Project's default marked, so the refusal is where a profile's name comes from when you do not know it. `oc_browser({action:"profiles"})` lists them too, and is worth calling first when authenticated state may already exist.
- Create a new managed profile with `create_profile`, using a short lowercase name such as `client-wordpress`. The profile is linked to the current Project automatically; the first linked profile becomes its default. Set `makeDefault:true` to switch explicitly.
- Use `link_profile` to share an existing profile with the current Project, or `set_default_profile` to link it and make it the default. An explicit `profile` always selects that profile regardless of Project.
- Chats using one profile share its browser window, its cookies and its site state, and each keeps its own tabs. A tab belongs to the chat that opened it, and to any sub-agent that chat spawned; asking for another chat's `targetId` is refused, and omitting `targetId` gives you one of your own tabs, opening a fresh one when you have none. Tabs a person opened, and tabs left by an earlier runtime run, belong to nobody: any chat may use one, and the first to use it takes it. Serialise work when two tasks could act on the *same* tab, and use separate profiles for genuinely independent logged-in identities.
- `claim` with a `targetId` takes a tab over from the chat that holds it, for when the operator wants this chat to carry on with a page another chat opened -- the one they are looking at, or one left behind by work that has moved on. **Ask them before claiming, and name the page you mean.** The other chat loses that tab, and if it is still working there it will find its page gone, so this is the operator's call rather than a way around a refusal. Claiming a page nobody owns needs no permission, and claiming one your own chat or its sub-agents already hold changes nothing -- it is already yours, and `takenFromAnotherChat` comes back false. Whoever ends up holding a tab is the one who closes it, so a claimed page is closed by the chat that took it. Once a tab has genuinely changed hands, the chat that lost it is refused if it tries to carry on there, and so are its sub-agents.
- When an operator wants whole browser windows kept apart rather than just tabs -- several Projects browsing at once, or one that must never share cookies with another -- give each Project its own profile with `create_profile`, `link_profile` and `set_default_profile`. Tell them the cost first: every extra profile is another Chromium holding roughly 200 MB while it runs, so this is worth it for a few busy Projects and wasteful for all of them.
- `oc_browser({action:"sessions"})` is a read-only inventory of the warm host browsers: the managed profile's running browser (`kind: managed-browser`) and each cached `existing-session` transport (`kind: chrome-mcp-session`). `activeCalls>0` means a browser call is using it now, `held` names a visible browser or human login on it, and `stoppable:true` means `stop` may release it.
- A warm browser is a temporary runtime, while its named profile is durable. `stop` with that profile intentionally releases the runtime and closes its tabs without deleting cookies or login state. Idle browsers, the managed profile's included, are also released automatically after the configured idle limit (an hour by default), or sooner under serious resource pressure: their tabs are gone, their logins remain, and the next call relaunches the browser. Severed browser processes are reaped automatically. Use `profiles`, `status` and `login_status` for profile, browser and handoff state rather than inferring them from the transport cache.
- A `404 tab not found` says why and lists the open tabs: the id is not open (use one from the list); the browser stopped answering and was restarted, so every tab it held is gone (open the page again); or the page stopped answering and was closed by the browser's recovery (open it again -- a page that hangs twice is too heavy for this instance). A snapshot or screenshot on a page whose renderer is not answering fails within seconds saying so, instead of waiting out the transport window: reload or close that tab rather than retrying the same call.
- **Close the tabs you opened once the work that needed them is finished, unless you mean to leave one open for the person, and `stop` the session when you are done browsing and none is left for them.** Open tabs cost real memory: each one holds a renderer process, and a page with embedded video or heavy media can hold hundreds of megabytes on its own. Leaving a handful open for hours is enough to push a tenant over its memory request. This is cheap to get right because the profile is durable -- closing a tab or stopping the session keeps cookies and login state, so you can reopen the page later and still be signed in. Do not keep a tab open merely to avoid logging in again.
- **To click, type or choose, name the element in words.** `oc_browser({action:"act", profile:"<name>", request:{kind:"click", find:"the Continue button under the delivery address"}})` needs no snapshot first: another model picks the element from the page, presses it and says what it pressed. A login or a form is one call with `steps`: `{action:"act", profile:"<name>", request:{steps:[{kind:"type", find:"email", text:"..."}, {kind:"type", find:"password", text:"..."}, {kind:"click", find:"sign in"}]}}`, up to 8 steps, stopping at the first one it is not sure of. When it is not sure it presses nothing and lists the closest elements; pass one of those as `ref`. A wrong click shows in the result, so check it and recover rather than snapshotting before every step. This keeps whole pages out of your conversation, which a snapshot does not. **Choose the mode by what you know:** one obvious target is `find`, with no snapshot first; a known flow or form is `steps` (with a `ref` for each step when you already hold the refs, so they run as one batch: never take a snapshot and then send single ref acts); an unfamiliar flow over several pages is `goal`. A click refused as covered (the error starts `[covered]`) means a pop-up or the browser's own prompt sits on the element: `find` and `steps` already try its dismiss control once and say so; otherwise dismiss what covers it yourself and click again, and never get past it with `evaluate`.
- **To confirm an act worked, say what the page should then show.** Add `expect` to any act, by `find`, `steps` or `ref`: `{kind:"click", find:"Add to cart", expect:"the cart shows 1 item"}`. The page is looked at again after the act, waiting a moment for a page that is still loading, and the result says yes, no or not sure in one line. Snapshot only on a no or a not sure, or to read what the page says. Describe what should be there ("a message says you are logged in"), not what should be gone.
- **For a short task on one site, give a goal.** `{action:"act", profile:"<name>", request:{goal:"log in", doneWhen:"the account page is open", inputs:{email:{text:"..."}, password:{text:"..."}}}}` hands the task to a decision model, which reads each page and presses its way there with no chat model in the loop. Use it for a login, a cookie banner, a known form, or a checkout up to its last button; use `steps` where you know the controls, and read the page yourself where the task means choosing between things. A call does at most 16 actions, stays on the page's site unless `sites` names more, and never presses pay, order, send, delete or publish: it stops before and hands the press to you, with the page's snapshot in the result. It also hands back when it needs something it was not given (a code, a captcha), when the page is not what it expected, or when a password or card field already holds something it did not type. The result lists every step by key, never the values. With no decision model connected it refuses; use `steps`. **A committing press is yours to make, and the user's to approve:** check the snapshot, then press it with `ref`.
- **To read one thing from a page, ask it.** `oc_browser({action:"snapshot", profile:"<name>", read:"the item total"})` returns the passage that answers, copied from the page, instead of the whole page: a price, a message, a table row, a fact from a long article. It reads the whole page, however long, where a snapshot stops at 80,000 characters. It says so when nothing on the page answers; then take a full snapshot.
- Take a full snapshot to **read widely** (a list to go through, a page to summarise), or when you already need its refs: `oc_browser({action:"snapshot", profile:"<name>", snapshotFormat:"ai", refs:"aria", ...})` returns `e...` refs `act` takes. `snapshotFormat:"aria"` is inspection-only: its raw `ax...` accessibility node ids cannot be passed to `act`. If an action rejects an old `ax...` ref, take a new actionable snapshot instead of retrying it.
- Before concluding that a visible popup, modal, menu, dialog or field is unavailable because it is missing from the snapshot, inspect the live DOM with a read-only `act` using `kind:"evaluate"`. Accessibility snapshots can omit portal content, hidden states, iframes or poorly labelled controls. Use the DOM result to choose a selector or take a fresh actionable snapshot; do not give up from the snapshot alone.
- Normal browser work does not open a viewer. Use the managed profile directly and avoid the extra visible-browser overhead unless a person needs to see or control it.
- When the operator explicitly asks to watch, make `panels` available first with `tools_load({tools:["panels"]})` if needed. Call `oc_browser({action:"observe", profile:"<name>", startUrl:"https://..."})`, wait for it to return a ready link, then call `panels({action:"open", kind:"browser", title:"Browser", url:"<url>"})` before saying the viewer is open. This starts one visible browser which automation continues to control and gives the person a view-only observer, so watching cannot create mouse or keyboard races.
- An observer link carries **Copy from browser**, so the person can lift text off the page while watching. Selecting fresh text is input as well, so an observer copies what the remote clipboard already holds; pasting into the remote browser and **Hand back** belong to a control session for the same reason. If they need to click, type, sign in or approve something, load `browser-login` and upgrade that same profile with `start_login`; never launch another browser against its profile directory.
- For a login that needs a person, load the `browser-login` child skill before calling `start_login`, even when `oc_browser` is already attached. Follow its handoff procedure through the `panels` call that opens the browser tab before telling the user control is ready. It covers the exact instructions to give the user, 2FA, reconnection, expiry, completion and verification.
- Treat `browser-control-request` and `browser-handback` system updates as authoritative instructions. Handle them directly with `browser-login`; never use `context_search`, web search or documentation searches to rediscover how browser control or hand-back works.
- If the user says the browser, viewer or control session is unavailable, inspect the named profile with `login_status` or `status`, then re-establish that same session through `start_login` or `observe`. Open a browser tab only when none is already open. After a runtime or Arc restart, first stop the whole managed browser process for that same profile, then start a fresh observer or handoff and open its new link in the browser tab. Do not create a second browser or ask the user to diagnose the browser plumbing.
- A file downloaded by the visible remote Chromium starts on the Arc machine. Once complete, the noVNC page automatically starts a local copy, whether it is open in the tab beside the chat or in a separate browser tab. The bottom-right noVNC tray provides **Save downloaded file** or named-file fallbacks, and Arc's controls above the browser also offer **Save N**. `start_login`, `observe` and `login_status` return `downloadDir` plus each completed file's exact `sourcePath`; call `login_status` when you need to inspect, process or copy a manually downloaded file into a workspace. Load `browser-login` or `novnc-help` when the operator needs help receiving it locally.
- `delete_profile` removes the profile globally, including its browser data and all Project bindings. Use `unlink_profile` when only the current Project should stop using a shared profile.

Normal agents can use managed host profiles directly. A sandboxed agent may use `player-one` and profiles linked to its current Project without broad host-browser control. Link the intended managed profile to the Project when that is the required scope. Enable `agents.defaults.sandbox.browser.allowHostControl`, or the equivalent per-agent setting, only when a trusted sandboxed agent needs unrelated host profiles, then restart that agent's session. Load `config-browser` if configuration help is needed.

The noVNC link uses the tenant's existing `/v1` HTTPS route and WebSocket upgrade. It needs no public VNC port: the runtime proxies to loopback noVNC, which talks to loopback VNC and the headed Chromium display. Full operation lives in `browser-login`.

## Playwright scripts

> **Environment:** `playwright-core` is installed globally, not locally. Always run scripts with:
> ```
> NODE_PATH=/usr/local/lib/node_modules node script.js
> ```

Two browser binaries are available. The built-in `oc_browser` tool works for most tasks (screenshots, scraping, clicking, form filling). **For video/screen recording, you MUST use Playwright via `exec`** -- the browser tool does not support `recordVideo`. Do not attempt video recording with the browser tool.

| Binary | Path | Best for |
|--------|------|----------|
| Chrome Headless Shell | `/opt/chrome-headless-shell/chrome-headless-shell` | Scraping, screenshots, PDF gen (faster, smaller) |
| Playwright Chromium | Bundled (default `chromium.launch()`) | Full browser features, complex SPAs |

**Prefer Chrome Headless Shell** -- it starts faster and uses less memory. Fall back to bundled Chromium only if you hit compatibility issues (e.g. a site that needs full browser features).

## Quick start

```javascript
const { chromium } = require("playwright-core");

// Chrome Headless Shell (preferred)
const browser = await chromium.launch({
  executablePath: "/opt/chrome-headless-shell/chrome-headless-shell",
});
// Or bundled Chromium (full browser):
// const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("https://example.com");
const title = await page.title();
const screenshot = await page.screenshot({ path: "/tmp/player-one/managed/screenshot.png" });
await browser.close();
```

## Common operations

- **Screenshot**: `await page.screenshot({ path, fullPage: true })`
- **PDF**: `await page.pdf({ path, format: "A4" })`
- **Extract text**: `await page.textContent("body")`
- **Wait for content**: `await page.waitForSelector(".loaded")`
- **Execute JS**: `await page.evaluate(() => document.title)`
- **Click**: `await page.click("button.submit")`
- **Fill form**: `await page.fill("input[name=q]", "search query")`
- **Select option**: `await page.selectOption("select#country", "GB")`
- **Get attribute**: `await page.getAttribute("a.link", "href")`
- **Wait for navigation**: `await page.waitForNavigation()`

## Web search fallback

When `web_search` is not available (not in your tool list, or answering with an error), use Playwright to search the web directly:

```javascript
const { chromium } = require("playwright-core");

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.goto("https://search.brave.com/search?q=" + encodeURIComponent("your query here"));
await page.waitForSelector("#results");
const results = await page.$$eval("#results .snippet", els =>
  els.slice(0, 10).map(el => ({
    title: el.querySelector("a")?.textContent?.trim(),
    url: el.querySelector("a")?.href,
    description: el.querySelector(".snippet-description")?.textContent?.trim(),
  }))
);
await browser.close();
```

**Expect CAPTCHAs.** Search engines (Google, DuckDuckGo, Bing) block or CAPTCHA headless browsers from datacenter IPs. Brave Search is less aggressive but can still throttle. Browser-based search is a last resort, not a reliable primary path.

If you do fall back to browser search, mention to the operator that `web_search` would be faster and more reliable with a search provider connected:
- Brave Search is one: sign up at https://brave.com/search/api/ (Free plan: 2,000 queries/month, no credit card).
- Connect it on the Accounts page (Admin → Accounts & Pools), like any provider; web search runs on that connection. Never put the key in `.env` or an agent command.

## Scraping patterns

### Extract all links from a page

```javascript
const links = await page.$$eval("a[href]", els =>
  els.map(el => ({ text: el.textContent?.trim(), href: el.href }))
);
```

### Get structured data from a table

```javascript
const rows = await page.$$eval("table tr", trs =>
  trs.map(tr => [...tr.querySelectorAll("td,th")].map(td => td.textContent?.trim()))
);
```

### Wait for network idle (SPAs)

```javascript
await page.goto("https://example.com", { waitUntil: "networkidle" });
```

### Handle cookie/consent banners

```javascript
const banner = await page.$("button[id*=accept], button[class*=consent]");
if (banner) await banner.click();
```

## Video recording

Record browser sessions as MP4 video. Useful for demos, walkthroughs, and documenting UI flows.

```javascript
const { chromium } = require("playwright-core");

const browser = await chromium.launch({
  executablePath: "/opt/chrome-headless-shell/chrome-headless-shell",
});
const context = await browser.newContext({
  recordVideo: {
    dir: "/tmp/player-one/managed/playwright-videos/",
    size: { width: 1280, height: 720 },
  },
});
const page = await context.newPage();

// Perform actions...
await page.goto("https://example.com");
await page.click("button.demo");
await page.waitForTimeout(2000);

// Close context to finalise the video file
await context.close();
await browser.close();

// The video is saved in /tmp/player-one/managed/playwright-videos/ as a .webm file
```

**Tips:**
- Video is saved when the **context** is closed, not the page.
- Output format is WebM. Use ffmpeg to convert to MP4 if needed: `ffmpeg -i input.webm -c:v libx264 output.mp4`
- Set `size` to match your viewport for crisp output.
- Save the video to a workspace via `workspace_write_file` so the operator can view it in the built-in video player.

## Output

Save output files to a workspace (via `workspace_write_file`) so the operator can see them. The chat UI renders `workspace://` links as clickable cards that open the built-in viewer (video player, image viewer, PDF viewer, etc.).

For **binary files** (videos, screenshots, PDFs), use `source_path` instead of `content` -- it copies the file directly without encoding:

```
workspace_write_file(workspaceId: "...", path: "demo.webm", source_path: "/tmp/player-one/managed/playwright-videos/output.webm")
```

Do **not** pass binary file contents as the `content` parameter -- use `source_path` for anything that is not plain text.

## Important

- **Always close the browser** in a `finally` block to avoid leaked processes.
- **Set timeouts** for navigation: `page.goto(url, { timeout: 30000 })`.
- Keep standalone Playwright scripts headless. Use the managed browser's `observe` action only when the operator asks to watch, and `start_login` when a person needs control.
- **Respect robots.txt and rate limits** when scraping external sites.
