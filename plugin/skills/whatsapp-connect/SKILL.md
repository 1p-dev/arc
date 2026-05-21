---
name: whatsapp-connect
description: "Connect WhatsApp messaging channel. Handles QR code generation, display via serve_file, scan confirmation, DM/group policy configuration, and disconnection. Use when the user asks to connect, link, set up, or configure WhatsApp."
metadata:
  {"openclaw": {"emoji": "📱"}}
disable-model-invocation: true
---

# WhatsApp Connect

Use this skill when the user wants to connect, reconnect, or configure their WhatsApp account.

**CRITICAL POLICY RULE**: Never leave `dmPolicy` as `"pairing"` (the upstream default). This auto-pairs anyone who messages the number. Always set it to `"allowlist"` with the user's number during setup.

## Important: do NOT use the `whatsapp_login` tool

The built-in `whatsapp_login` tool returns the QR as a ~10KB base64 data URL. You cannot reliably display it -- it gets truncated by output limits and the chat UI blocks `data:` image URIs.

**Always use `whatsapp_connect` instead.** It handles the QR internally and returns a URL.

---

## Connection workflow

### Step 1: Configure channel security FIRST

Before generating any QR code, set the WhatsApp channel policy. Ask the user:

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

If `connected: true`, WhatsApp is linked. Move to group setup.

If `connected: false` and the QR expired, generate a fresh one with `action: "start"` and repeat.

### Step 4: Verify

```
whatsapp_connect({ action: "status" })
```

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

This removes all WhatsApp auth data. The user can re-link any time. A gateway restart is recommended for a clean state.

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
| QR code expires before scan | Baileys QR TTL ~60s | Generate a new one with `action: "start"` |
| QR not visible in chat | `qrMarkdown` not in response | Copy the `qrMarkdown` field verbatim into your message |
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
