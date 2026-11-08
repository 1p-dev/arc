---
name: whatsapp-connect
description: "Connect WhatsApp messaging channel. Handles QR code generation, display via serve_file, scan confirmation, DM/group policy configuration, and disconnection. Use when the user asks to connect, link, set up, or configure WhatsApp."
metadata:
  {"player-one": {"summary": "Connecting, linking, reconnecting or disconnecting WhatsApp with `whatsapp_connect` (never `whatsapp_login`): DM allowlist set before the QR code, showing the QR, waiting for the phone to link, the self-message test, fixing a link that says connected but carries no messages, group setup, and binding the number to the agent that should answer. Setup and repair only; sending WhatsApp messages is `channel-whatsapp`.", "emoji": "📱"}}
disable-model-invocation: true
---

# WhatsApp Connect

Use this skill when the user wants to connect, reconnect, or configure their WhatsApp account.

**Heads-up before you start: tell the user Telegram is the better fit for agentic use.** WhatsApp's bot support is basic and gives you limited functionality. It was never designed for agentic use. WhatsApp also allows only 3 fresh device-link attempts per hour and a maximum of 4 linked devices per account. Telegram offers proper bot accounts, no linked-device caps, and richer event surfaces. Mention this once when the user asks to set up WhatsApp, especially if they are choosing a primary channel for the agent. Proceed with WhatsApp if that is what they want, but make sure they know the trade-offs.

**DEFAULT SETUP POLICY**: Use `dmPolicy: "allowlist"` with the user's number for an ordinary single-owner setup. The upstream `"pairing"` default is also closed by default: it blocks an unknown sender, issues a code and waits for explicit owner approval. It never accepts a sender automatically. Use it only when the user wants owner-reviewed sender onboarding.

## Important: do NOT use the `whatsapp_login` tool

The built-in `whatsapp_login` tool returns the QR as a ~10KB base64 data URL. You cannot reliably display it -- it gets truncated by output limits and the chat UI blocks `data:` image URIs.

**Always use `whatsapp_connect` instead.** It handles the QR internally and returns a URL.

---

## Connection workflow

### Step 1: Configure channel security FIRST

**This order is load-bearing, not style.** A `config.patch` to `channels.whatsapp` is hot-applied: the runtime automatically stops and restarts the WhatsApp channel, so a manual runtime restart is never needed for channel config changes. Patching after a QR is generated kills the in-flight device link. The scan can still register server-side, so status later claims "connected", but the listener is dead, the phone shows "Couldn't link device" and nothing flows (verified live 2026-07-08; the tell is a `channels.whatsapp failed` runtime notice at the moment of the patch). Finish ALL channel config before `action: "start"`, and never patch `channels.whatsapp` between generating a QR and a link confirmed by the self-message test.

Before generating any QR code, set the WhatsApp channel policy. You need the user's phone number for the allowlist — but you may already have it: **check the contacts directory first.** Look for `kind: "operator"` contacts with a phone/WhatsApp channel row:

```
contacts_manage({ action: "list", listId: "list_main", limit: 200 })
```

If you find the operator's number, confirm instead of asking cold: *"Shall I lock WhatsApp to +447700900123 (from your contact entry)?"*. Only if contacts have nothing, ask:

> "What is your WhatsApp number? (International format, e.g. +447700900123)"

Then configure the channel:

```
runtime({ action: "config.patch", raw: JSON.stringify({
  channels: { whatsapp: {
    enabled: true,
    dmPolicy: "allowlist",
    allowFrom: ["+<user's number>"],
    groupPolicy: "disabled"
  } }
}) })
```

This ensures only the user's number can DM the agent. Everyone else is ignored.

**`groupPolicy` accepts `"open" | "allowlist" | "disabled"` only.** Do not use `"off"` -- the runtime rejects it with `INVALID_CONFIG` and the WhatsApp plugin will not load. Use `"disabled"` for the same effect (agent stays out of all groups).

### Inbound DM approval mode (separate from QR linking)

QR linking authorises this Player One instance as a linked WhatsApp device. `dmPolicy` separately controls which people may reach the agent after that device is online.

If the user explicitly wants owner-reviewed sender onboarding, set `dmPolicy: "pairing"`. An unknown sender's DM remains blocked and WhatsApp sends them a short approval code for the owner to approve.

The runtime separately keeps at most 3 pending inbound DM approval requests for the WhatsApp channel. Each unapproved request expires after 1 hour. Those coincidentally matching numbers are an independent runtime limit for sender approval. They neither consume nor report WhatsApp's external device-link allowance.

Only an owner-authorised session can review these requests. Always list pending requests before approving the exact code:

```
channel_pairing({ action: "list", channel: "whatsapp" })
channel_pairing({ action: "approve", channel: "whatsapp", code: "<pending code>" })
```

For a named WhatsApp account, include the same `accountId` in both calls. Use `whatsapp_connect` for QR/device linking and `channel_pairing` only for inbound requests created by `dmPolicy: "pairing"`.

### Step 2: Generate QR

```
whatsapp_connect({ action: "start" })
```

The tool returns a `qrMarkdown` field containing a markdown image tag.

**You MUST copy the `qrMarkdown` value verbatim into your response.** The user cannot see tool results -- only your message text. If you do not include it, the QR will not be visible.

The runtime keeps one active QR login per WhatsApp account for about 3 minutes, and serves each returned QR image for about 3 minutes. QR values rotate during that window. A normal repeated `action: "start"` reuses the fresh active login and returns its latest QR instead of creating another login. If the user has not scanned promptly, tell them you are refreshing the image and call `start` again.

WhatsApp enforces a separate external allowance of 3 fresh device-link attempts per hour. Refreshing the rotating QR from the same active login reuses that attempt. Starting again after the active login expired, failed, was disconnected or was force-restarted creates a fresh attempt and consumes the allowance. Track fresh attempts in the conversation and pause for the user's confirmation before starting the third one within an hour.

**Example response:**

> ![WhatsApp QR Code](/__files__/abc123/whatsapp-qr.png)
>
> Scan the QR code above with WhatsApp (Settings > Linked Devices > Link a Device).
> Scan it promptly because the QR value may rotate. Let me know when you have scanned it.

### Step 3: Wait for scan

After the user says they have scanned:

```
whatsapp_connect({ action: "wait", timeoutMs: 120000 })
```

**Tell the user device linking can take a while. Be patient and keep WhatsApp open in the foreground.** After the scan, the phone completes the handshake and syncs initial state with the new device. Small accounts settle in seconds, but accounts with years of history can sit on "Linking…" for a few minutes. That sync is required. The server only confirms the link once it completes, so aborting mid-link guarantees a broken link. If the user says "nothing's happening yet", reassure them and wait. Never call `disconnect` or force a relink while the phone still shows "Linking…". A normal repeated `start` is only useful before scanning, when the visible QR needs refreshing.

If `connected: true`, WhatsApp is linked. Move to Step 4.

If `connected: false` and the QR expired, call `action: "start"` again. It returns the latest rotating QR from the same login while that login remains fresh. After the roughly 3-minute active window ends, it creates a fresh link attempt and consumes one of WhatsApp's 3 hourly attempts. Confirm with the user first if that would be the third fresh attempt.

If the phone shows an explicit error like **"Couldn't link device"** right after scanning (rather than quietly timing out), stop and investigate before retrying. First check whether anything restarted the channel during linking. A `channels.whatsapp` config patch is the usual culprit; WhatsApp also briefly refuses new links immediately after a broken link. See the error reference for the full cause ladder.

### Step 4: Self-test (no restart needed)

Once `wait` returned `connected: true`, the runtime brings the WhatsApp account online automatically. The inbound listener starts the moment device linking completes. You do **not** need to restart the runtime. Go straight to the end-to-end test:

**WhatsApp contact accounts are channel-specific.** The ordinary WhatsApp setup uses the default account, represented by an empty `account` on a contact row and `accountId:"default"` in channel tools. Set a named account only when that exact WhatsApp account exists; never copy an account such as `main` from Telegram. `whatsapp_connect({action:"status"})` reports the default stored link; by itself it proves neither that an arbitrary named contact account exists nor that the route can send. When a flow will use the contact, its one pre-flight message must use the stored WhatsApp address and the same `accountId`; a direct test that drops a named account proves a different route.

1. Ask the user if you can send a WhatsApp message **to their own number** — this is the cleanest end-to-end test.

**Tell the user not to wait for a notification.** A message to your own number lands in the "Message yourself" / note-to-self chat and WhatsApp does **not** raise a notification for it, so a missing banner does **not** mean failure. The real confirmation is on our side: the runtime receives the inbound message and the agent reacts to it. Judge success by whether the message reached the agent, not by a phone alert.

(If inbound genuinely never arrives even though the link is healthy — device listed on the phone, config correct, status connected — a one-off `gateway({ action: "restart" })` is a safe fallback to re-wire listeners. It should not normally be necessary.)

**Broken-connect is a known WhatsApp failure mode, not an edge case.** The phone's "Linking…" spinner can run for a long time then quietly time out without surfacing an error, while the runtime's device-link handshake has already returned `connected: true`. Status will keep reporting "connected" but no messages flow in either direction. **The only fix is a full disconnect and retry because the partially-connected state cannot be repaired in place.** Always validate with the self-message after **every** link or relink, with no exceptions. Device linking is not done until that message round-trips.

**A link can also be revoked minutes after it looked successful.** Signature: `wait` returned `connected: true` and status shows the number, but the device never appears in the phone's **Linked Devices** list, and the channel soon falls into a repeating "session logged out" / 401 `channel exited` loop in the runtime log. The phone never completed its side and WhatsApp's server revoked the device link. Treat it exactly like broken-connect: disconnect, have the user clear any pending entries on the phone, and retry once cleanly. If **every** attempt ends this way, stop and surface the exact attempts and bounded runtime evidence to the operator. Say only that it *might* be a platform issue; do not claim the runtime library or socket options are the cause without evidence.

If the self-message doesn't appear within ~30s:

1. Ask the user to open **WhatsApp → Settings → Linked Devices** on the phone and look for the device entry that matches the link time.
2. **If the device is NOT listed**: linking timed out on the phone side; this is the broken-connect state. Call `whatsapp_connect({ action: "disconnect" })` to clear the bogus credentials runtime-side, then start over from Step 2 once all channel config is stable. The next start is a fresh device-link attempt, so count it against WhatsApp's 3-per-hour allowance and confirm first if it is the third.
3. **If the device IS listed**: the device link completed on both sides. Re-check the chosen DM policy. For the recommended `"allowlist"` setup, the user's number must be in `allowFrom`. Then run `whatsapp_connect({ action: "status" })`. If status is healthy and config is right but inbound still does not arrive, this is a routing problem. Surface it to the operator.

Do **not** try to "wait a bit longer" or call `wait` again — once the phone has timed out, no amount of patience brings the link back. Disconnect, then retry.

Once the self-message succeeds, move to group setup (if needed).

---

## Group setup (optional, ask after connection)

Ask the user:

> "Do you want the agent to be active in any WhatsApp groups?"

### If yes:

1. Ask them to add the connected WhatsApp number to their group
2. Ask them to send a test message in the group -- it must **@mention the agent**, or be a reply to one of the agent's own messages. A plain group message is dropped by the default mention gate before it reaches you, and you will see nothing.
3. The agent will receive the message on the WhatsApp channel -- check the incoming session for the group JID (format: `120363XXXXXXXXXX@g.us`)
4. Configure the group:

```
runtime({ action: "config.patch", raw: JSON.stringify({
  channels: { whatsapp: {
    groupPolicy: "open",
    groups: {
      "120363XXXXXXXXXX@g.us": { requireMention: true }
    }
  } }
}) })
```

Setting `requireMention: true` means the agent only responds when @mentioned in the group (recommended). Set to `false` for the agent to respond to every message.

To add multiple groups, add an entry per JID to `groups`.

> **⛔ Never put a group JID in `groupAllowFrom`.** It filters **senders** (phone numbers), not groups. A `@g.us` JID there can never match a sender, so with `groupPolicy: "allowlist"` it silently blocks **every** group message, with no error and no visible log line. Group access is restricted by the `groups` map, which is why `groupPolicy` stays `"open"` above: a non-empty `groups` map already limits replies to the listed groups and excludes all others.
>
> `groupAllowFrom` is only for restricting **which people** may trigger the agent in groups. To use it, set `groupPolicy: "allowlist"` and list **phone numbers**, keeping the `groups` map as-is.

### If no:

```
runtime({ action: "config.patch", raw: JSON.stringify({
  channels: { whatsapp: { groupPolicy: "disabled" } }
}) })
```

---

## Decide which agent answers, and where its chats file

Linking the device only teaches Player One how to talk to WhatsApp. Without a binding,
every inbound message goes to the **default agent**, so a number connected for
one particular agent is answered by another.

The binding also carries `projectId`, which decides the Project the resulting
conversations are filed under. Inbound messages carry no Project of their own,
so omitting it files them under Default -- usually not where the agent lives,
and the operator then finds an agent that looks like it has never been used.
Set both whenever the agent is not the default one in the default Project.

Load `config-bindings` for the `match` shapes and the silent-failure modes;
`telegram-connect` has the same write worked through end to end.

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

This stops the live listener and removes all WhatsApp auth data **on the agent side only** — no runtime restart is needed. The phone still has this device listed under **WhatsApp → Settings → Linked Devices** until the user removes it there. Until they do, the stale entry counts against their 4-linked-device cap and can confuse future reconnection attempts.

**Always tell the user to also remove the device on their phone:**

1. Open WhatsApp on the phone → **Settings → Linked Devices**.
2. Tap the entry for this agent (look for a recently-added device matching the link time).
3. Tap **Log Out** to revoke it.

The user can re-link any time with `whatsapp_connect({ action: "start" })` once both sides are clean. (Only if the tool's response explicitly recommends a restart — an older runtime without the runtime-stop path — offer one.)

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
| `dmPolicy` | `"allowlist"` / `"pairing"` / `"open"` | Who can DM the agent. `"allowlist"` permits configured senders; `"pairing"` blocks unknown senders until an owner approves their code; `"open"` permits everyone. Use `"allowlist"` for ordinary single-owner setup |
| `allowFrom` | `string[]` | Phone numbers allowed to DM (e.g. `["+447700900123"]`) |
| `groupPolicy` | `"allowlist"` / `"open"` / `"disabled"` | Sender-level gate for group messages: `"open"` lets any group member through, `"allowlist"` requires the sender in `groupAllowFrom`, `"disabled"` blocks all groups. It does NOT select which groups -- `groups` does that. Note: `"off"` is rejected with `INVALID_CONFIG` -- use `"disabled"` |
| `groupAllowFrom` | `string[]` | **Phone numbers** allowed to trigger the agent in groups (e.g. `["+447700900123"]`), used only when `groupPolicy: "allowlist"`. Never put a group JID here -- see the warning in Group setup |
| `groups` | `Record<JID, { requireMention?: boolean }>` | Per-group config, keyed by group JID. **This is the group allowlist**: once non-empty, only the listed groups get replies (`"*"` matches all) |
| `selfChatMode` | `boolean` | Allow the user to chat with themselves via the agent |
| `debounceMs` | `number` | Debounce inbound messages (default 0) |

---

## Error reference

| Symptom | Cause | Fix |
|---|---|---|
| Unknown sender receives a code and the agent stays silent | `dmPolicy` is `"pairing"` | This is expected. Use `channel_pairing` to list and approve the exact code only when the user wants that sender admitted |
| Agent responds to unexpected DMs | `dmPolicy` is `"open"`, `allowFrom` is too broad, or the sender was explicitly approved while using `"pairing"` | Inspect the policy and approved sender, then use `"allowlist"` with the intended `allowFrom` for a single-owner setup |
| Agent responds in random groups | No `groups` map, so no group is being selected | Add a `groups` entry per group the agent should answer in; every other group is then excluded. Do NOT reach for `groupAllowFrom` -- that filters senders |
| Agent responds to every group message | `requireMention` is false or missing | Set `groups: { "<JID>": { requireMention: true } }` |
| Group messages produce no reply and nothing in the logs | Most likely the default mention gate (a plain group message is stored as context and dropped), or a group JID wrongly placed in `groupAllowFrom` with `groupPolicy: "allowlist"`, which blocks every group message | Check the config against Group setup above. Ask for a test message that @mentions the agent. The runtime logs the first drop per group at info level saying the message arrived but was dropped by policy -- read that before concluding messages are not being delivered |
| QR code expires before scan | QR values rotate while the active login remains available for about 3 minutes | Call `action: "start"` again to render the latest QR. The current active login is reused, so this refresh is not a fresh link attempt |
| QR not visible in chat | `qrMarkdown` not in response | Copy the `qrMarkdown` field verbatim into your message |
| Phone shows "Can't link new devices" | WhatsApp may have refused the link because 3 fresh attempts were made within an hour, or because the account's Linked Devices list is full or contains stale entries | If 3 fresh attempts were used, wait for the external hourly window to clear. Otherwise open WhatsApp → Settings → Linked Devices, remove unused entries, then make one clean `action: "start"` attempt |
| Phone errors "Couldn't link device" / "try again later" right after a scan, while the runtime keeps waiting or reports "connected" with no active listener | In order of likelihood: (1) the device link was disrupted on our side, usually because a `channels.whatsapp` config patch during login restarted the channel (tell: a `channels.whatsapp failed` notice at patch time; see Step 1); (2) WhatsApp temporarily refuses new links after a broken or revoked link; (3) repeated fresh attempts reached WhatsApp's external 3-per-hour limit. A device-link protocol change on WhatsApp's side is possible but rare (last: May 2026) and cannot be concluded from a failed scan alone because the other causes mimic it | Stop generating QRs. Finish all config, have the user remove dead entries in Linked Devices, and wait for the external allowance when necessary before making ONE clean attempt with no config changes during linking. Confirm it with the self-message test. If a genuinely clean later attempt still fails identically, surface raw facts to the operator: the exact phone error, attempt timing and runtime log lines. Do not assert a diagnosis such as "the WhatsApp library is out of date"; only the operator can verify the platform's library pin against upstream |
| Linked OK, then minutes later a repeating "session logged out" / 401 loop; device absent from the phone's Linked Devices | Phone never completed its side of the device link; WhatsApp revoked it server-side | Disconnect, have the user clear pending entries on the phone, retry once cleanly and confirm with the self-message test. If it recurs on every attempt, surface the exact evidence and say only that it *might* be a platform issue |
| `whatsapp_not_installed` | Extension not loaded | Install with `1p plugins install whatsapp`, restart runtime |
| `config reload skipped (invalid config): channels.whatsapp.groupPolicy` | Patched `groupPolicy: "off"` -- not a valid value | Re-patch with `groupPolicy: "disabled"` (schema accepts `"open" \| "allowlist" \| "disabled"`) |
| Session drops after hours | Baileys reconnection | Re-scan QR with `force: true`; config is preserved |

---

## What NOT to do

- Do not use `whatsapp_login` -- it returns raw base64 you cannot display
- Do not try to embed QR images in artifacts or inline markdown
- Do not spin up HTTP servers manually for QR display
- Do not set `groupPolicy: "open"` with an empty `groups` map, and not without explicit user consent -- that combination reaches every group the account is in. `groupPolicy: "open"` alongside a populated `groups` map is the normal, safe setup: the map is what restricts which groups get replies (see Group setup)
- Do not silently refresh or restart QR linking. Before scanning, a normal repeated `action: "start"` reuses the fresh active login and serves its latest rotating QR. A fresh or restarted link attempt consumes one of WhatsApp's 3 external attempts per hour. Tell the user what you are doing and confirm before the third fresh attempt. Once scanning starts, wait for linking to finish and do not disconnect or force a relink
