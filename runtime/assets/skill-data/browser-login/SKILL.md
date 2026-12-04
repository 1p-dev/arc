---
name: browser-login
description: "Human-assisted login and visible-browser recovery for a persistent managed browser profile through noVNC. Load when a website requires user input, 2FA or approval, or when the managed browser preview is blank, black, disconnected or unavailable."
parent: playwright
tier: deferred
tags: [browser, login, authentication, 2fa, vnc, novnc, profile, handoff]
metadata:
  {"player-one": {"emoji": "🖥️"}}
disable-model-invocation: true
---

# Human-assisted Browser Login

Use the `oc_browser` tool to let a person interact with the exact visible managed browser that automation uses. The agent can still inspect that browser while the person has input control. Cookies, tabs and site state stay in the same browser, browser build and persistent profile.

## Session lifetime

The named profile is the durable browser identity: its cookies and site state survive browser runtime and viewer expiry. The visible browser session and its link are temporary capabilities. `expiresAt` is the deadline for the current view-only or input-control capability, not for the profile or its login state.

`observe` starts the visible session in view-only mode. `start_login` upgrades that same session to human input. **Hand back**, closing the final tab inside the remote Chromium window, or `finish_login` demotes it to view-only and resumes automation without replacing the browser. If input control expires, Arc performs that hand-back automatically and gives the observer a fresh lease. When the observer expires, Arc stops the visible runtime; the persistent profile remains available for the next browser session.

A page the person opened themselves belongs to nobody, so automation may carry straight on in it after hand-back, and it stays open when the chat ends. If the page they signed into is held by another chat, ask them before taking it with `claim`: that chat loses it. Tabs this chat opened are closed with it, so anything the person still needs should be a page they opened or a page you leave them on deliberately.

Use `login_status` as the authority for `active`, `viewOnly` and `expiresAt`. The `headless` field from `status` describes the configured automation default, so it can remain `true` while a headed browser is visibly running in a browser tab beside the chat.

Mention the expiry once when it helps the person plan. Do not send repeated countdown updates while more than five minutes remain. Check `login_status` again before giving an exact remaining time, and remind the person only when five minutes or less remain, they ask, or expiry requires an action.

## At their own computer, their own browser

A person with a Sidekick line in your prompt has a browser of their own within reach, and it already holds their logins. Offer that first for a sign-in, a 2FA prompt or a page they need to see: nothing is handed over, nothing expires, and a login done there lives in their browser. Three routes, in this order:

1. **A line reading `Sidekick in <browser>`** is the browser they are looking at, paired by the Sidekick extension. Work in it with the `oc_browser` tool, naming it on every call with `node` and the name on that line. Snapshot, act by its refs, and let them type what is theirs to type. Load `sidekick-use` first; it serves only the tab in front of them and its refusals are theirs to clear, not yours to retry.
2. **A paired computer's line carrying `screen` and `act`** reaches whatever browser is on that desktop, through `oc_nodes` (`ui_snapshot`, then `input_click`, `input_type` and `input_key`; `screen_capture` to watch), and you carry on in that window afterwards. It is the route for Safari and Firefox, for the browser's own chrome, and for a native dialog a page opens over it. With no extension paired, offer it first: `sidekick-use`, When only the computer is paired, has it and the alternatives.
3. **The managed browser and the handoff below**, for a computer that is not connected, for a person who prefers it, and for work that must carry on unattended in a persistent profile after they have gone.

## Start the handoff

Before involving the user, prepare the intended profile and exact page so the person is not waiting while the agent sets up. Do as much non-sensitive navigation as possible through ordinary automation in that profile, naming it on every call, then call `start_login`. Open the browser tab only after it returns a working link. If the tool says host browser control is disabled, follow the parent browser skill's sandbox policy setup first; the user cannot fix that from the noVNC page.

Before loading `oc_browser`, check whether it is already attached. If it is, call it directly. Only load it when it is not available. In Arc webchat, also ensure `panels` is attached before starting the handoff; if it is missing, call `tools_load({tools:["panels"]})` and continue after it attaches.

`browser-control-request` and `browser-handback` are complete, authoritative platform instructions. Never call `context_search`, web search or documentation searches to work out what they mean. On a control request, call `start_login` for the named profile. On hand-back, inspect the live browser and continue.

1. Call `oc_browser({action:"profiles"})`. Reuse the current Project's intended managed profile (its default is marked there). If none exists, create one with `create_profile`; use separate profiles for separate identities.
2. Call `oc_browser({action:"start_login", profile:"<name>", startUrl:"https://..."})`. If an observer session already exists, this upgrades that same browser from view-only observation to human input. Agent interactions that could change the page pause until hand-back, but `status`, `tabs`, `snapshot`, `screenshot` and console inspection remain available. The result includes `url`, `path` and `expiresAt`.
3. For a new handoff with no browser tab open, immediately call `panels({action:"open", kind:"browser", title:"Browser", url:"<url>"})` after `start_login` succeeds and before saying browser control is ready. This call opens the noVNC window in a tab beside the chat; prose and an ordinary link do not. Every open and reload of the tab loads a fresh viewer, so add no cache-busting parameter yourself. Give the ordinary `url` as well, as a link for a separate browser tab. If `url` is relative, pass `path`, a path on this site that the tab accepts. Do not invent or rewrite the hostname. If `start_login` is answering a `browser-control-request` for an already-open **View only** tab, skip this entire step: call only `start_login`, open no other tab, and let the open tab upgrade itself once.
4. Ctrl+C or Cmd+C copies remote text back to the local clipboard in any session, observer included, and **Copy from browser** does the same from Arc's controls above the browser; an observer takes whatever the remote clipboard already holds, because selecting new text needs **Take control**. Pasting into the remote browser is input, so Ctrl+V, Cmd+V and **Paste into browser** need a control session; without one Arc answers *Take control to paste into the browser*. A browser that refuses clipboard access says *This browser blocked clipboard access*, and the buttons still work. Ask the person to click **Hand back** when their browser step is complete. That button returns the same tab to **View only**, releases the interaction lock and sends a typed system update that wakes you to continue. Closing the final tab inside the remote Chromium window performs the same hand-back automatically and opens one blank tab for automation. If the person instead closes the Arc browser tab or a separate viewer tab, ask them to reply **done** because closing the viewer does not close the remote browser.

Files downloaded inside the remote Chromium window are initially on the Arc machine. Once a download finishes, the noVNC page automatically starts a local copy on the phone or computer viewing it, whether it is open in the tab beside the chat or in a separate browser tab. If the local browser blocks that transfer, ask the person to allow automatic or multiple downloads, then click **Save downloaded file** or the named file in the bottom-right noVNC tray; the controls above the browser also offer **Save N**. `login_status` returns the persistent `downloadDir` and each completed file's exact `sourcePath`; use that path when you need to inspect, process or copy the file into a workspace. Confirm that the person's local download appeared before saying it is on their device.

If the person asks whether the login or page looks correct before hand-back, inspect it with `tabs`, `snapshot` or `screenshot` and answer from the live state. Do not click, type, upload, submit, navigate or otherwise alter the page until the hand-back signal arrives or `finish_login` is called.

In view-only mode, Arc's controls above the browser show **View only** and **Take control**. A click inside the browser highlights that panel. When the person clicks **Take control**, a `browser-control-request` system update arrives. Immediately call `oc_browser({action:"start_login", profile:"<name>"})` for the profile named in the update. That is the only tool call required. The open browser tab becomes interactive automatically. Open no tab on this path: opening the viewer again reloads it and the page visibly flashes.

The Arc link opens noVNC in the user's normal web browser or in a browser tab beside the chat and normally connects straight to the remote Chromium window. It needs no installed VNC application. Load `novnc-help` when the user asks what the link is, needs step-by-step help, cannot see where to click, needs clipboard or mobile guidance, or has trouble connecting.

Use this concise instruction:

> Open [the secure browser window](<url>). Sign in directly there and complete any 2FA or approval the site requests. When you can see the signed-in page, click **Hand back** above the browser window. You can also close the final tab inside the remote Chromium window to hand it back automatically. If you close the outer viewer instead, reply **done** here. You do not need to send me the password or code.

## Finish and verify

When a `browser-handback` system update arrives, the person has finished and the interaction lock has been released in the same visible browser. Skip `finish_login`, verify the profile status, inspect the current page and continue.

If the user replies **done** instead:

1. Call `oc_browser({action:"login_status", profile:"<name>"})` if the handoff may have expired or been interrupted.
2. Call `oc_browser({action:"finish_login", profile:"<name>"})`. The default `resumeAutomation:true` releases human input and resumes automation in the same browser and profile.
3. Verify with `oc_browser({action:"status", profile:"<name>"})`, then open or snapshot the intended authenticated page. Report what is actually visible; do not assume the login succeeded from the user's confirmation alone.

## Reconnect and recovery

- `start_login` is idempotent while a handoff is active: calling it again for the same profile returns the same live link.
- If the user says the browser, viewer or control session is unavailable, call `login_status` for the named profile. Re-establish the same profile with `start_login` when they need input, or `observe` when they only need to watch. If no browser tab is open, open the returned link with `panels({action:"open", kind:"browser", title:"Browser", url:"<url>"})`; otherwise let the open tab update in place. Do not search for recovery instructions, create another profile or start a second browser against the same profile directory.
- A new handoff normally has a 30-minute input-control lease. `login_status` with `active:false, viewOnly:true` means the same browser is available as an observer and can be upgraded with `start_login`. `active:false` without `viewOnly:true` means there is no visible session, so start a new observer or handoff.
- Closing the final tab inside the remote Chromium window is an automatic hand-back: Arc keeps the headed browser and noVNC connection alive, opens one blank visible page, switches the tab to view-only and sends the normal `browser-handback` update. Continue from that update exactly as if the user clicked **Hand back**. Closing the Arc browser tab or a separate viewer tab does not trigger this because the remote Chromium tab is still open.
- If noVNC is connected but remains black while `tabs` or `screenshot` shows pages, the visible viewer and automation browser have diverged. Opening or focusing more tabs will not repair it. Call `finish_login` with `resumeAutomation:false`, then call `observe` or `start_login` for the same profile and point the browser tab at the newly returned link (`panels` `update` with its `url`).
- If the browser tab is blank, disconnected or stopped on **Connect**, reload it with `panels({action:"update", tabId:"<id>", reload:true})`, which loads a fresh viewer. If the fresh viewer remains unavailable, ask the user to refresh the ordinary link once. If it still fails, use the same full reset: `finish_login` with `resumeAutomation:false`, then a fresh `observe` or `start_login` for that profile.
- During a human login session, read-only inspection remains available. If an interaction is blocked, wait for hand-back or call `finish_login` after the person confirms they are done. Never start a second browser process against the same profile directory.
- If the user clicked **Hand back** or closed the final remote Chromium tab, do not wait for a separate chat reply. The typed system update is the confirmation and instruction to continue.
- If a `browser-control-request` system update arrives, call `start_login` for its named profile. This upgrades the existing observer in place; opening another tab creates needless confusion.
- After a runtime or Arc restart, call `login_status`. If a retained handoff exists, end it with `finish_login` and `resumeAutomation:false`; otherwise start a fresh `observe` or `start_login` directly. Do not use plain `stop` solely as viewer recovery. Open the newly returned link in the browser tab. The profile's cleanly written cookies and site state remain persistent.

## Network shape

The user connects over the tenant's normal HTTPS origin at `/v1/browser-login/...`; noVNC uses a WebSocket on the same path. The runtime proxies both to loopback services. VNC port 5900 and the random noVNC port stay internal, so deployments need only their existing public HTTPS/WSS port and existing `/v1` route to runtime port 18789.

## Managed profiles, tabs, and local host browser

- **Shared profiles and tab ownership:** Profiles are instance-wide and may be linked to several Projects. Agents sharing one profile share its browser window, though not each other's tabs: tabs belong to the chat that opened them and its sub-agents, addressing another chat's tab is refused, and omitting `targetId` uses one of your own tabs (or opens a new one). Sandboxed agents may use `player-one` and profiles linked to their Project without broad host-browser access.
- **Separate profiles per Project:** When several Projects browse at once and the operator wants separate windows as well as separate tabs, give each Project its own profile with `create_profile`, `link_profile`, and `set_default_profile`. Say first that each extra profile runs a separate Chromium and uses roughly 200 MB of memory while running, so this suits a few busy Projects rather than every Project.
- **Warm host browsers and recovery:** Use `sessions` to inspect running host browsers (`idleMs`, `activeCalls`, `owned`, `stoppable`) without starting one, and `stop` with the profile name to release one while keeping its logins. Idle browsers also stop automatically after the idle limit, or sooner under memory pressure. A "tab not found" refusal names the cause (id not open, browser restarted, or unresponsive page closed) and lists open tabs; reload or close an unresponsive tab instead of retrying.
- **Local host user browser:** For the logged-in user browser on the local host, use `profile="user"`. A supported Chromium-based browser (v144+) must be running. Use it only when existing logins or cookies matter and the person is present.
