---
name: whatsapp-connect
description: "Connect WhatsApp messaging channel. Handles QR code generation, display via serve_file, scan confirmation, DM/group policy configuration, and disconnection. Use when the user asks to connect, link, set up, or configure WhatsApp."
metadata:
  {"openclaw": {"emoji": "📱"}}
disable-model-invocation: true
---

# WhatsApp Connect

Use this skill when the user wants to connect, reconnect, or configure their WhatsApp account.

**Heads-up before you start: tell the user Telegram is the better fit for agentic use.** WhatsApp's bot support is basic, it gives you limited functionality. It was never designed for agentic use. Also, there are server-side caps (e.g. 3 pending pairing requests per channel, 1h expiry; max 4 linked devices per account). Telegram offers proper bot accounts, no linked-device caps, and richer event surfaces. Mention this once when the user asks to set up WhatsApp, especially if they're choosing a primary channel for the agent. Proceed with WhatsApp if that's what they want — just make sure they know the trade-offs going in.

**CRITICAL POLICY RULE**: Never leave `dmPolicy` as `"pairing"` (the upstream default). This auto-pairs anyone who messages the number. Always set it to `"allowlist"` with the user's number during setup.

## Important: do NOT use the `whatsapp_login` tool

The built-in `whatsapp_login` tool returns the QR as a ~10KB base64 data URL. You cannot reliably display it -- it gets truncated by output limits and the chat UI blocks `data:` image URIs.

**Always use `whatsapp_connect` instead.** It handles the QR internally and returns a URL.

---

## Connection workflow

### Step 1: Configure channel security FIRST

**This order is load-bearing, not style.** A `config.patch` to `channels.whatsapp` is hot-applied: the gateway automatically stops and restarts the WhatsApp channel (a manual gateway restart is never needed for channel config changes). Patching after a QR is generated kills the in-flight pairing: the scan can still register server-side, so status later claims "connected", but the listener is dead — the phone shows "Couldn't link device" and nothing flows (verified live 2026-07-08; the tell is a `channels.whatsapp failed` gateway notice at the moment of the patch). Finish ALL channel config before `action: "start"`, and never patch `channels.whatsapp` between generating a QR and a link confirmed by the self-message test.

Before generating any QR code, set the WhatsApp channel policy. You need the user's phone number for the allowlist — but you may already have it: **check the contacts directory first.** Look for `kind: "operator"` contacts with a phone/WhatsApp channel row:

```
contacts_manage({ action: "list", listId: "list_main", limit: 200 })
```

If you find the operator's number, confirm instead of asking cold: *"Shall I lock WhatsApp to +447700900123 (from your contact entry)?"*. Only if contacts have nothing, ask:

> "What is your WhatsApp number? (International format, e.g. +447700900123)"

Then configure the channel:

```
gateway({ action: "config.patch", path: "channels.whatsapp", raw: JSON.stringify({
  enabled: true,
  dmPolicy: "allowlist",
  allowFrom: ["+<user's number>"],
  groupPolicy: "disabled"
}) })
```

This ensures only the user's number can DM the agent. Everyone else is ignored.

**`groupPolicy` accepts `"open" | "allowlist" | "disabled"` only.** Do not use `"off"` -- the gateway rejects it with `INVALID_CONFIG` and the WhatsApp plugin will not load. Use `"disabled"` for the same effect (agent stays out of all groups).

### Step 2: Generate QR

```
whatsapp_connect({ action: "start" })
```

The tool returns a `qrMarkdown` field containing a markdown image tag.

**You MUST copy the `qrMarkdown` value verbatim into your response.** The user cannot see tool results -- only your message text. If you do not include it, the QR will not be visible.

**Pairing cap.** WhatsApp limits each channel to **3 pending pairing requests at a time**, each expiring **1 hour** after generation. Every `action: "start"` call consumes a slot, whether or not the user scans. If the cap is hit, the user's phone shows **"Can't link new devices"** and no further QRs will work until slots free up. Tell the user this up front when you generate the first QR, e.g. *"This is QR 1 of up to 3 — if you don't scan within 60 seconds I can issue another, but only up to 3 in any rolling hour."* Before the third regeneration, pause and confirm with the user rather than burning the budget silently.

**Example response:**

> ![WhatsApp QR Code](/__files__/abc123/whatsapp-qr.png)
>
> Scan the QR code above with WhatsApp (Settings > Linked Devices > Link a Device).
> It expires in about 60 seconds. Let me know when you have scanned it.

### Step 3: Wait for scan

After the user says they have scanned:

```
whatsapp_connect({ action: "wait", timeoutMs: 120000 })
```

**Tell the user pairing can take a while — be patient and keep WhatsApp open in the foreground.** After the scan, the phone completes the handshake and syncs initial state with the new device; small accounts settle in seconds, but accounts with years of history can sit on "Linking…" for a few minutes. That sync is required — the server only confirms the link once it completes, so aborting or regenerating mid-link guarantees a broken pairing. If the user says "nothing's happening yet", reassure them and wait; do **not** fire another QR (that burns one of the 3 pending pairing slots), and never call `disconnect` while the phone still shows "Linking…".

If `connected: true`, WhatsApp is linked. Move to Step 4.

If `connected: false` and the QR expired, generate a fresh one with `action: "start"` and repeat (mind the 3-per-hour cap noted in Step 2).

If the phone shows an explicit error like **"Couldn't link device"** right after scanning (rather than quietly timing out), do **not** immediately regenerate — retries burn pairing slots. First check whether anything restarted the channel mid-pairing (a `channels.whatsapp` config patch is the usual culprit — see Step 1); WhatsApp also briefly refuses new links right after a just-broken pairing. See the error reference for the full cause ladder.

### Step 4: Self-test (no restart needed)

Once `wait` returned `connected: true`, the gateway brings the WhatsApp account online automatically — the inbound listener starts the moment pairing completes. You do **not** need to restart the gateway. Go straight to the end-to-end test:

**WhatsApp contact accounts are channel-specific.** The ordinary WhatsApp setup uses the default account, represented by an empty `account` on a contact row and `accountId:"default"` in channel tools. Set a named account only when that exact WhatsApp account exists; never copy an account such as `main` from Telegram. `whatsapp_connect({action:"status"})` reports the default stored link; by itself it proves neither that an arbitrary named contact account exists nor that the route can send. When a flow will use the contact, its one pre-flight message must use the stored WhatsApp address and the same `accountId`; a direct test that drops a named account proves a different route.

1. Ask the user if you can send a WhatsApp message **to their own number** — this is the cleanest end-to-end test.

**Tell the user not to wait for a notification.** A message to your own number lands in the "Message yourself" / note-to-self chat and WhatsApp does **not** raise a notification for it, so a missing banner does **not** mean failure. The real confirmation is on our side: the gateway receives the inbound message and the agent reacts to it. Judge success by whether the message reached the agent, not by a phone alert.

(If inbound genuinely never arrives even though the link is healthy — device listed on the phone, config correct, status connected — a one-off `gateway({ action: "restart" })` is a safe fallback to re-wire listeners. It should not normally be necessary.)

**Broken-connect is a known WhatsApp failure mode, not an edge case.** The phone's "Linking…" spinner can run for a long time then quietly time out without surfacing an error, while the gateway's pairing handshake has already returned `connected: true`. Status will keep reporting "connected" but no messages flow in either direction. **The only fix is a full disconnect and retry — the partially-connected state cannot be repaired in place.** Always validate with the self-message after **every** link or relink, no exceptions — the pairing is not done until that message round-trips.

**A link can also be revoked minutes after it looked successful.** Signature: `wait` returned `connected: true` and status shows the number, but the device never appears in the phone's **Linked Devices** list, and the channel soon falls into a repeating "session logged out" / 401 `channel exited` loop in the gateway log. The phone never completed its side and WhatsApp's server revoked the pairing. Treat it exactly like broken-connect: disconnect, have the user clear any pending entries on the phone, and retry once cleanly. If **every** attempt ends this way, stop and surface the exact attempts and bounded gateway evidence to the operator. Say only that it *might* be a platform issue; do not claim the gateway library or socket options are the cause without evidence.

If the self-message doesn't appear within ~30s:

1. Ask the user to open **WhatsApp → Settings → Linked Devices** on the phone and look for the device entry that matches the time of pairing.
2. **If the device is NOT listed**: pairing timed out on the phone side; this is the broken-connect state. Call `whatsapp_connect({ action: "disconnect" })` to clear the bogus credentials gateway-side, then start over from Step 2. Warn the user this consumes one of the 3-per-hour pairing slots, so they may need to wait if they've already burned through several attempts.
3. **If the device IS listed**: the pairing actually took on both sides. Re-check the config (`dmPolicy` must be `"allowlist"`, the user's number must be in `allowFrom`) and run `whatsapp_connect({ action: "status" })`. If status is healthy and config is right but inbound still doesn't arrive, this is a routing problem — surface to the operator.

Do **not** try to "wait a bit longer" or call `wait` again — once the phone has timed out, no amount of patience brings the link back. Disconnect, then retry.

Once the self-message succeeds, move to group setup (if needed).

---

## Group setup (optional, ask after connection)

Ask the user:

> "Do you want the agent to be active in any WhatsApp groups?"

### If yes:

1. Ask them to add the connected WhatsApp number to their group
2. Ask them to send a test message in the group
3. The agent will receive the message on the WhatsApp channel -- check the incoming session for the group JID (format: `120363XXXXXXXXXX@g.us`)
4. Configure the group:

```
gateway({ action: "config.patch", path: "channels.whatsapp", raw: JSON.stringify({
  groupPolicy: "allowlist",
  groupAllowFrom: ["120363XXXXXXXXXX@g.us"],
  groups: {
    "120363XXXXXXXXXX@g.us": { requireMention: true }
  }
}) })
```

Setting `requireMention: true` means the agent only responds when @mentioned in the group (recommended). Set to `false` for the agent to respond to every message.

To add multiple groups, include all JIDs in `groupAllowFrom` and add entries to `groups`.

### If no:

```
gateway({ action: "config.patch", path: "channels.whatsapp", raw: JSON.stringify({
  groupPolicy: "disabled"
}) })
```

---

## Testing the connection

After setup, guide the user through these tests:

1. **DM from allowlisted number** -- agent should respond
2. **DM from non-allowlisted number** -- agent should stay silent
3. **Group message without @mention** (if requireMention is true) -- agent should stay silent
4. **Group message with @mention** -- agent should respond

---

## Disconnecting

```
whatsapp_connect({ action: "disconnect" })
```

This stops the live listener and removes all WhatsApp auth data **on the agent side only** — no gateway restart is needed. The phone still has this device listed under **WhatsApp → Settings → Linked Devices** until the user removes it there. Until they do, the stale entry counts against their 4-linked-device cap and can confuse future reconnection attempts.

**Always tell the user to also remove the device on their phone:**

1. Open WhatsApp on the phone → **Settings → Linked Devices**.
2. Tap the entry for this agent (look for a recently-added device matching the time of pairing).
3. Tap **Log Out** to revoke it.

The user can re-link any time with `whatsapp_connect({ action: "start" })` once both sides are clean. (Only if the tool's response explicitly recommends a restart — an older gateway without the runtime-stop path — offer one.)

---

## Reconnection

If the WhatsApp session drops (phone restart, Baileys timeout):

1. Run `whatsapp_connect({ action: "start", force: true })` to generate a fresh QR
2. Have the user re-scan
3. All policy config (dmPolicy, groups, etc.) is preserved -- no need to reconfigure

---

## Config reference

| Field | Type | Description |
|---|---|---|
| `dmPolicy` | `"allowlist"` / `"pairing"` / `"open"` | Who can DM the agent. **Always use `"allowlist"`** |
| `allowFrom` | `string[]` | Phone numbers allowed to DM (e.g. `["+447700900123"]`) |
| `groupPolicy` | `"allowlist"` / `"open"` / `"disabled"` | Which groups the agent participates in. Note: `"off"` is rejected with `INVALID_CONFIG` -- use `"disabled"` |
| `groupAllowFrom` | `string[]` | Group JIDs allowed (e.g. `["120363XXX@g.us"]`) |
| `groups` | `Record<JID, { requireMention?: boolean }>` | Per-group config |
| `selfChatMode` | `boolean` | Allow the user to chat with themselves via the agent |
| `debounceMs` | `number` | Debounce inbound messages (default 0) |

---

## Error reference

| Symptom | Cause | Fix |
|---|---|---|
| Agent responds to all DMs | `dmPolicy` is `"pairing"` (default) | Set to `"allowlist"` with `allowFrom` |
| Agent responds in random groups | `groupPolicy` not set or `"open"` | Set to `"allowlist"` with `groupAllowFrom` |
| Agent responds to every group message | `requireMention` is false or missing | Set `groups: { "<JID>": { requireMention: true } }` |
| QR code expires before scan | Baileys QR TTL ~60s | Generate a new one with `action: "start"` (mind the 3-per-hour pairing cap) |
| QR not visible in chat | `qrMarkdown` not in response | Copy the `qrMarkdown` field verbatim into your message |
| Phone shows "Can't link new devices" | Pairing-request cap hit (3 pending per channel, each expires 1h after generation) | Tell the user to either wait ~1h for old requests to expire, or open WhatsApp → Settings → Linked Devices on the phone and remove any pending/unused entries; then retry `action: "start"` |
| Phone errors "Couldn't link device" / "try again later" right after a scan, while the gateway keeps waiting or reports "connected" with no active listener | In order of likelihood: (1) the pairing was disrupted on our side — usually a `channels.whatsapp` config patch mid-login restarted the channel (tell: a `channels.whatsapp failed` notice at patch time; see Step 1); (2) WhatsApp briefly refuses new links right after a just-broken/revoked pairing; (3) accumulated attempts tripped a per-account cooldown (~1h+). A pairing-protocol change WhatsApp-side is possible but rare (last: May 2026) and cannot be concluded from a failed scan alone — the other causes mimic it | Stop generating QRs. Finish all config, have the user remove dead entries in Linked Devices, wait it out (the refusal after a single broken pairing clears in minutes; a cooldown from repeated attempts can need an hour or more), then ONE clean attempt with no config changes mid-link, confirmed by the self-message test. If a genuinely clean post-cooldown attempt still fails identically, surface to the operator with raw facts (exact phone error, attempt timing, gateway log lines) — do NOT assert a diagnosis such as "the WhatsApp library is out of date"; only the operator can verify the platform's library pin against upstream |
| Linked OK, then minutes later a repeating "session logged out" / 401 loop; device absent from the phone's Linked Devices | Phone never completed its side of the pairing; WhatsApp revoked the link server-side | Disconnect, have the user clear pending entries on the phone, retry once cleanly and confirm with the self-message test. If it recurs on every attempt, surface the exact evidence and say only that it *might* be a platform issue |
| `whatsapp_not_installed` | Extension not loaded | Install with `openclaw plugins install whatsapp`, restart gateway |
| `config reload skipped (invalid config): channels.whatsapp.groupPolicy` | Patched `groupPolicy: "off"` -- not a valid value | Re-patch with `groupPolicy: "disabled"` (schema accepts `"open" \| "allowlist" \| "disabled"`) |
| Session drops after hours | Baileys reconnection | Re-scan QR with `force: true`; config is preserved |

---

## What NOT to do

- Do not use `whatsapp_login` -- it returns raw base64 you cannot display
- Do not leave `dmPolicy` as `"pairing"` -- it auto-accepts everyone
- Do not try to embed QR images in artifacts or inline markdown
- Do not spin up HTTP servers manually for QR display
- Do not set `groupPolicy: "open"` without explicit user consent
- Do not silently regenerate the QR over and over -- each `action: "start"` consumes one of **3 pending pairing slots** with a **1-hour expiry**. After two unscanned attempts, pause and confirm with the user before issuing a third
