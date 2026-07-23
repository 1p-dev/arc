---
name: browser-login
description: "Human-assisted login for a persistent managed browser profile through noVNC. Load when a website requires a user to sign in, complete 2FA, approve a prompt, use a passkey alternative, solve a challenge, or otherwise interact with the visible browser before the agent continues authenticated automation."
parent: playwright
tier: deferred
tags: [browser, login, authentication, 2fa, vnc, novnc, profile, handoff]
metadata:
  {"openclaw": {"emoji": "🖥️"}}
disable-model-invocation: true
---

# Human-assisted Browser Login

Use the `oc_browser` tool to hand the exact persistent managed profile to a person, then take it back for automation. Cookies and site state written during the visible session remain in that profile.

## Start the handoff

Before involving the user, make sure `start_login` returns a working link. If the tool says host browser control is disabled, follow the parent browser skill's sandbox policy setup first; the user cannot fix that from the noVNC page.

1. Call `oc_browser({action:"profiles"})`. Reuse the current Project's intended managed profile. If none exists, create one with `create_profile`; use separate profiles for separate identities.
2. Call `oc_browser({action:"start_login", profile:"<name>", startUrl:"https://..."})`. This stops ordinary automation for that profile and returns `url`, `path` and `expiresAt`.
3. Give the user a clickable link using `url`. If `url` is relative, use `path` as a same-origin webchat link. Do not invent or rewrite the hostname. In Easy webchat, when `preview_url` is available and an embedded viewer would help, call `preview_url({url:"<url>", mode:"wide"})` to open noVNC beside the chat. Pair that call with `[Open the browser window in wide preview](preview-url://<URL-encoded-url>?mode=wide)` so the user can reopen it, and retain the ordinary clickable URL as a new-tab fallback. Do not pass a `workspaceId` for a browser-login link.
4. Wait for the user to confirm completion. Do not call snapshots, clicks or navigation on that profile while the handoff is active.

The Easy link opens noVNC in the user's normal web browser or Easy's wide preview and normally connects straight to the remote Chromium window. It needs no installed VNC application. Load `novnc-help` when the user asks what the link is, needs step-by-step help, cannot see where to click, needs clipboard or mobile guidance, or has trouble connecting.

Use this concise instruction:

> Open [the secure browser window](<url>). Sign in directly there and complete any 2FA or approval the site requests. When you can see the signed-in page, close that browser-window tab and reply **done** here. You do not need to send me the password or code.

## Finish and verify

After the user replies that login is complete:

1. Call `oc_browser({action:"login_status", profile:"<name>"})` if the handoff may have expired or been interrupted.
2. Call `oc_browser({action:"finish_login", profile:"<name>"})`. The default `resumeAutomation:true` closes the visible browser cleanly and starts managed automation on the same profile.
3. Verify with `oc_browser({action:"status", profile:"<name>"})`, then open or snapshot the intended authenticated page. Report what is actually visible; do not assume the login succeeded from the user's confirmation alone.

## Reconnect and recovery

- `start_login` is idempotent while a handoff is active: calling it again for the same profile returns the same live link.
- A handoff normally expires after 30 minutes. If `login_status` returns `active:false`, call `start_login` again and give the user the new link.
- If the page is blank or disconnected, ask the user to refresh the same link once. If it remains unavailable, call `finish_login` with `resumeAutomation:false`, then start a fresh handoff.
- If automation says the profile is in a human login session, finish the handoff before continuing. Never start a second browser process against the same profile directory.
- If the gateway restarts during login, the link ends. Start a fresh handoff; the browser's last cleanly written cookies remain in the managed profile.

## Network shape

The user connects over the tenant's normal HTTPS origin at `/v1/browser-login/...`; noVNC uses a WebSocket on the same path. The gateway proxies both to loopback services. VNC port 5900 and the random noVNC port stay internal, so deployments need only their existing public HTTPS/WSS port and existing `/v1` route to gateway port 18789.
