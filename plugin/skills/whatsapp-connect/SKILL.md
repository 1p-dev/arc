---
name: whatsapp-connect
description: "Connect WhatsApp messaging channel. Handles QR code generation, display via serve_file, and scan confirmation. Use when the user asks to connect, link, or set up WhatsApp."
metadata:
  {"openclaw": {"emoji": "📱"}}
disable-model-invocation: true
---

# WhatsApp Connect

Use this skill when the user wants to connect their WhatsApp account for text messaging.

## Important: do NOT use the `whatsapp_login` tool

The built-in `whatsapp_login` tool returns the QR as a ~10KB base64 data URL embedded in the tool result. You **cannot** reliably copy, embed, or re-use that base64 string -- it will be truncated by output limits. The chat UI also blocks `data:` image URIs via Content Security Policy.

**Always use `whatsapp_connect` instead.** It handles everything internally and returns a clean URL.

## Workflow

### Step 0: Configure channel security FIRST

Before generating any QR code, you MUST set the WhatsApp channel policy. The default is `"pairing"` which means **anyone who messages the number can chat with the agent**. Always set it to `"allowlist"` with the user's number.

Ask the user: "What is your WhatsApp number? (international format, e.g. +447700900123)"

Then configure the channel:

```
gateway({ action: "config.patch", path: "channels.whatsapp", raw: JSON.stringify({
  enabled: true,
  dmPolicy: "allowlist",
  allowFrom: ["+<user's number>"],
  groupPolicy: "off"
}) })
```

If the user wants to add more numbers later, patch the `allowFrom` array.

### Step 1: Generate QR

```
whatsapp_connect({ action: "start", force: false })
```

The tool returns a `qrMarkdown` field containing a markdown image tag like `![WhatsApp QR Code](/__files__/abc123/whatsapp-qr.png)`.

**You MUST copy the `qrMarkdown` value verbatim into your response.** The user cannot see tool results -- only your message text. If you do not include it, the QR will not be visible.

**Example response to the user:**

> ![WhatsApp QR Code](/__files__/abc123/whatsapp-qr.png)
>
> Scan the QR code above with WhatsApp (Settings > Linked Devices > Link a Device).
> It expires in about 60 seconds. Let me know when you have scanned it.

### Step 2: Wait for scan

After the user says they have scanned it (or you want to check):

```
whatsapp_connect({ action: "wait", timeoutMs: 120000 })
```

If `connected: true`, WhatsApp is linked. Confirm to the user.

If `connected: false` and the QR expired, generate a fresh one with `action: "start"` and repeat.

### Step 3: Verify

```
whatsapp_connect({ action: "status" })
```

Returns whether WhatsApp is currently linked.

## Disconnecting

To unlink WhatsApp and clear credentials:

```
whatsapp_connect({ action: "disconnect" })
```

This removes all WhatsApp auth data. The user can re-link any time by running the connect flow again.

## Troubleshooting

- **QR expired before user could scan**: Generate a new one. The QR lasts ~60 seconds.
- **User sees SSL warning**: The `/__files__/` URL uses the gateway domain which has a valid cert. If they still see a warning, they may be on the wrong URL. Double-check the domain.
- **WhatsApp extension not installed**: The tool will tell you. Install it with `openclaw plugins install whatsapp`.
- **User wants to re-link**: Use `force: true` in the start action.

## What NOT to do

- Do not use `whatsapp_login` -- it returns raw base64 you cannot display.
- Do not try to embed QR images in artifacts, HTML, or inline markdown.
- Do not try to copy base64 from one tool result into another tool call.
- Do not spin up HTTP servers manually.
- Do not use the sidecar site hosting for QR codes (self-signed cert issues).
