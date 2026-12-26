# Managed browser

This page explains the machinery behind [Log in for it once, let it work from then on](https://docs.1p.dev/recipes/browser-login/) and the secure browser window described in [The preview pane](https://docs.1p.dev/parts/preview-pane/).

## The idea the rest follows from

A named profile is a durable identity on disk; the browser process over it is disposable. Cookies and site state live in the profile directory, so releasing a browser closes its pages and its Chromium processes and leaves that directory intact: the next call reopens the same profile still signed in. Nothing has to stay running to stay logged in, which is what makes both the memory policy and the login handoff work.

## Profiles

Profiles are installation-wide and named, and the default is `player-one` (`DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME` in `runtime/src/browser/constants.ts`). A profile's data directory is `<state dir>/browser/<name>/user-data` unless it configures its own (`runtime/src/browser/chrome.ts`), so on a single-machine install that is `~/.1p/browser/<name>/user-data`.

A profile is an identity, not a password store: it remembers that a session is signed in, not what was typed. Credentials belong in the [vault](vault.md). One profile is one identity, so two accounts on the same site need two profiles, and agents sharing a profile share its browser window, though not each other's tabs.

## The tool

The runtime tool is `browser` (`runtime/src/agents/tools/browser-tool.ts`) and reaches agents as `oc_browser`, because `runtime/src/agents/player-one-tools.ts` prefixes runtime tools with `oc_` unless they are on a short keep-list. Every call that touches a page or a tab, and `start` and `stop`, names its browser: `profile` for a managed one, `node` for a paired or node-hosted one, or `target: "sandbox"` for a sandboxed agent's own. A call that names none is refused before anything runs, with the browsers the caller could name and the Project default marked (`runtime/src/agents/tools/browser-tool.targets.ts`). The inventory and login-handoff reads that name none (`status`, `profiles`, `sessions`, `login_status`, `finish_login`) take the session's Project default, then `player-one`.

| Group | Actions |
|---|---|
| Navigation and interaction | `start`, `stop`, `open`, `navigate`, `focus`, `close`, `claim`, `act`, `upload`, `dialog` |
| Inspection | `status`, `profiles`, `tabs`, `snapshot`, `screenshot`, `console`, `pdf`, `sessions` |
| Profile administration | `create_profile`, `delete_profile`, `link_profile`, `unlink_profile`, `set_default_profile` |
| Visible sessions | `observe`, `start_login`, `login_status`, `finish_login` |

Automation is Playwright (`playwright-core`, pinned in `runtime/package.json`) over the Chrome DevTools Protocol against a Chromium the runtime launches and owns (`runtime/src/browser/chrome.ts`, with the CDP plumbing beside it). Accessibility snapshots come from Playwright's `ariaSnapshot` in `ai` mode, which is where the `[ref=…]` identifiers that `act` takes come from. The always-available `playwright` skill (`runtime/assets/skills/playwright/`) lets an agent script the same browser directly for screenshots, PDFs, scraping and video capture.

An `act` is given as `request`, or as the same fields on the call itself. Beside a `request`, the call's own `targetId`, `timeoutMs` and `expect` count as if they were inside it, and two different `targetId`s are refused before anything runs. What the act does is read from `request` alone, and the result names any act field outside it that had no effect (`runtime/src/agents/tools/browser-tool.act-request.ts`).

Setup is agent-first: asking the assistant for a separate login runs `create_profile`, which also links the new profile to the current Project, then `set_default_profile` where it should be that Project's default.

Screenshots come from `screenshot`: PNG or JPEG, whole page or one element addressed by a `ref` from `snapshot` with `snapshotFormat="ai"`, returned to the agent as an image.

Files go into a page with `upload`, from paths under the uploads directory (`/tmp/player-one/uploads`), in one of three ways (`runtime/src/browser/routes/agent.act.hooks.ts`). Given the file input itself, as `selector` or `element` (its CSS selector) or `inputRef`, the files are set on it as Playwright's `setInputFiles` does: this works on a hidden input, and the page gets one `input` and one `change` event. Given a `ref` to click, the click must open a file chooser within `timeoutMs` (5 seconds by default) and the files must be set on it, or the call fails, saying so: a button that opens a menu instead fails with "opened no file chooser". Given neither, the files are only armed for the chooser a later click opens, and the answer says so (`armed: true` with a note) rather than claiming a file was attached. `selector` with `ref` or `inputRef`, or with a different `element`, is refused.

## Per-project binding

Bindings live in the table `project_browser_profiles` (`runtime/src/player-one-db/schema.ts`), keyed on `(project_id, profile_name)` with an `is_default` column, a cascade from `projects`, and a partial unique index enforcing one default per Project rather than application code. The API is `runtime/src/projects/browser-profiles.ts`.

Profiles are shared and bindings are not, which is the difference between the two removal actions: `delete_profile` removes the profile and every binding to it, `unlink_profile` only the current Project's association. Browser data is never duplicated per Project. Sandboxed agents may use `player-one` and the profiles linked to their Project even where host browser control is off.

## The login handoff

Routine work is headless and unobserved. A visible session is an explicit upgrade of the same browser, never a second one beside it.

1. The agent prepares the profile and the exact page through ordinary automation.
2. `observe` upgrades that profile to a headed browser and returns a capability URL whose path carries `?mode=observe` and whose viewer loads with `view_only=1`. Automation continues in it.
3. `start_login` upgrades the same session in place: same token, same backend, `viewOnly` flips to false, and the originating agent session key is recorded.
4. The agent calls `preview_url({ url, mode: "wide", cacheBust: true })`, which is what actually opens the window beside the chat. `ui/src/components/right-panel/UrlPreviewPane.tsx` derives the hand-back, control-request and status endpoints from that URL.
5. The person signs in. While they hold input, every action that could change the page is refused and `status`, `profiles`, `tabs`, `snapshot`, `screenshot` and `console` stay available, so the agent can answer "does this look right?" without racing the keyboard.
6. **Hand back** posts to `POST /v1/browser-login/<token>/hand-back`, which releases human input, keeps automation attached to the same Chromium process and profile, demotes the session to a view-only observer, and delivers a typed `browser-handback` system entry to the originating session. The preview closes on the 200. Closing the last tab inside the remote window does the same automatically; if the person closes the outer viewer instead, they say so in chat and the agent calls `finish_login`.

From view only, **Take control** posts to `/request-control` and delivers a `browser-control-request` entry; the agent answers with `start_login` and the already-open preview upgrades itself.

Passwords never pass through the agent because the keystrokes travel over VNC into the remote Chromium and the agent's action set is cut to inspection for the duration. Nothing about the sign-in enters the transcript.

### Control lifetime

`DEFAULT_LOGIN_TTL_MS` is 30 minutes and a caller-supplied `ttlMs` is clamped between one minute and two hours (`runtime/src/browser/human-login.ts`). Any profile-scoped browser action refreshes an observer's window back to the default. When input control expires the runtime performs the hand-back itself and gives the observer a fresh lease; when the observer expires the visible backend stops and the profile stays on disk. `start_login` is idempotent while a handoff is live.

Session state is held in memory, so a runtime restart ends every live link. Note that `status.headless` reports the configured automation default rather than the live visible state, which is why `login_status` is the authority for `active`, `viewOnly` and `expiresAt`.

## The visible stack

TigerVNC, Openbox, wmctrl, noVNC and websockify, all listening on loopback. The only public route is the installation's own HTTPS and WSS origin under `/v1/browser-login`, so no VNC port, VPN or tunnel is exposed. The eight-character VNC password generated per handoff rides in the URL fragment, so it never reaches the HTTP server.

The runtime image installs that stack behind the `PLAYER_ONE_INSTALL_BROWSER` build argument (`runtime/Dockerfile`); bare metal can instead run the visible browser in the container built from `runtime/Dockerfile.sandbox-browser`, which mounts the host's browser runtime read-only so both modes use the same executable.

## Downloads

A download made in the visible window lands on the Player One machine, in a per-session folder under `Player One Downloads` inside the profile directory. It is not on the person's device yet.

`GET /v1/browser-login/<token>/status` lists the session's completed regular files and `/downloads/<name>` streams one as an attachment. The script injected into the proxied viewer (`runtime/src/browser/novnc-clipboard-bridge.ts`) polls that list and starts a local save for each new file; where the viewing browser blocks it, **Save downloaded file** in the noVNC tray or **Save N** in the preview pill does it by hand. Agents get `downloadDir` and each file's `sourcePath` back, so a file can reach a workspace directly.

## Memory and automatic releases

On Linux hosts with a systemd user session, `launchPlayerOneChrome` (`runtime/src/browser/chrome.ts` and `runtime/src/browser/chrome-scope.ts`) launches managed Chromium in its own transient user scope (`player-one-browser-<profile>-<id>.scope`) via `systemd-run --user --scope` with absolute memory caps (`MemoryHigh=min(3G, 25% of host RAM)`, `MemoryMax=min(4G, 30% of host RAM)`, `OOMPolicy=kill`; explicitly configured `browser.scope.memoryHigh`/`memoryMax` values are never clamped) and unsets `DBUS_SESSION_BUS_ADDRESS` inside the child so Chromium's root and renderer processes stay inside that scope instead of sharing the gateway unit's cgroup or migrating to `app-org.chromium.*`. After CDP is ready, the launcher verifies `/proc/<pid>/cgroup` once and warns (`evt=browser.scope.escaped`) while clearing `scopeUnit` if the root moved out of its scope. Because `--password-store=basic` is passed unconditionally, stripping `DBUS_SESSION_BUS_ADDRESS` does not affect profile cookies or logins unless `browser.extraArgs` overrides `--password-store=` to use a D-Bus keyring. A runaway tab is throttled or OOM-killed inside the browser scope rather than the gateway unit; if scope creation fails at runtime, the launcher logs `evt=browser.scope.fallback` and falls back to plain `spawn`. Windows, macOS, Docker, and non-systemd Linux hosts skip scope wrapping unchanged.

Because the transient scope lives outside `player-one-gateway.service`, a managed browser can outlive the gateway if the gateway is killed hard or `systemctl --user stop` hits `TimeoutStopSec` before browser shutdown finishes. When the gateway restarts, startup reaping (`reapUntrackedBrowserProfiles`) or the next `ensureBrowserAvailable` closes or reaps the surviving scoped browser; if the gateway unit is stopped and not restarted, the browser remains running (bounded by its scope `MemoryMax`, 4 GiB by default) until stopped explicitly with `systemctl --user stop player-one-browser-*.scope`.

Each extra profile is a separate Chromium and costs roughly 200 MB while it runs, and the tool tells agents to say so before creating one.

`runtime/src/browser/chrome-mcp-sweeper.ts` runs every five minutes (`CHROME_MCP_SWEEP_INTERVAL_MS`) and never deletes a profile. It reaps ownership-proved Chromium processes whose transport has gone away; it releases inactive owned sessions past the idle failsafe, one hour by default (`DEFAULT_BROWSER_IDLE_FAILSAFE_HOURS` in `runtime/src/browser/config.ts`, with `browser.idleFailsafe.idleHours` as the lever); and under memory pressure it releases the single longest-idle session past 30 minutes (`CHROME_MCP_PRESSURE_IDLE_MS`). That pressure tier fires only while the resource governor is enforcing and its posture is shed or halt, so an installation under its limit never sees it. Nothing is stopped without ownership proof: the command line must carry `--user-data-dir` for the resolved managed directory and the matching `--remote-debugging-port`.

## The action watchdog

A heavy page can wedge the browser, and before #675 nothing at the control layer bounded a route handler: the caller's transport deadline returned with a message saying the operation might still be fine while the handler ran on, and a promise that never settled kept `activeCalls` above zero so the idle sweeper could never release the browser. `runWatchedBrowserAction` now races every page action against a budget of 60 seconds, abandons an overrun, recovers the browser, and throws a named error that reaches the tool as a 504 whose text tells the agent what happened and what to try instead, word for word, past the transport wrapper's own enhancers. A reading of the managed browsers' private memory above a cap refuses the action before it runs and stops the browser.

Recovery from a hung call closes only the tab that call was using, which the runtime records when the call starts, whether or not the caller named one. Every chat's other tabs stay open. The whole browser is restarted only when that tab is not known, when it will not close, or when the browser still does not answer once it is closed; the log line says which (`restartReason=tab-unknown`, `tab-close-failed` or `silent-after-tab-close`). The caller is told that its tab was closed, and if the tab was another chat's, that chat is told on its next call (`runtime/src/browser/recovery-closed-tabs.ts`).

A call that needs the browser while it is being stopped waits for the stop to finish and then starts it again, because a stopping Chromium still answers for a moment (`runtime/src/browser/browser-stops.ts`). A reset, a delete and the start of the sign-in window count as one stop from beginning to end, so such a call cannot launch a browser in a folder that is being moved or on the port the window needs. If the profile was deleted meanwhile, the call is refused. A call that runs out of time during a stop closes and stops nothing (`recovery=already-stopping`). A stop never waits for a call.

## What the Resources page counts

Admin > Resources (`/admin/resources`) has a Browser section (`/admin/resources#browser-processes`) built from `runtime/src/browser/resource-diagnostics.ts`, cached for ten seconds and shared with the `resource_status` tool. Four tiles (Managed Chrome, Agent browser use, Owned processes, Private memory) sit above a row per profile with State, Tabs, Agent use, Idle and Processes.

Private memory is the sum of `RssAnon` across ownership-proved processes, because Chromium's processes share large mappings and adding their ordinary resident figures would overstate the total badly. Where the host exposes no trustworthy inventory the page reads Not measured rather than zero. Agent use separates a live automation attachment from work executing at that instant, and opening a viewer counts as neither.

The page is monitoring, not control: the tool's `sessions` and `stop` actions release a browser, and the graph marks where one was released automatically.

## Known limits

- Passkeys and password managers on the person's own computer do not follow into the remote window, because both are bound to that device. The site's other routes are the way through: a code by message, an authenticator, a QR code or a security key.
- Handoffs and observer sessions do not survive a runtime restart. The profile's cleanly written cookies do.
- The floating pill is desktop only. On a phone the download control is a small overlay and hand back happens through chat.
- Native VNC client access is deliberately not offered: HTTP ingress cannot carry a per-session TCP contract, and the same-origin noVNC link needs nothing installed.

## Related

- [Projects](projects.md), which own the bindings and the default, and [Sandboxed agents](sandbox.md), for the host-browser policy gate.
- [Resource awareness](resources.md), for the governor postures the pressure tier reads.
- [Vault](vault.md), [Tools and tool policy](../runtime/tools.md) and [Sessions and chat history](../runtime/sessions.md).
- [Log in for it once, let it work from then on](https://docs.1p.dev/recipes/browser-login/) and [The preview pane](https://docs.1p.dev/parts/preview-pane/), the customer pages this explains.
