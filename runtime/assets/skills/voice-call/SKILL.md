---
name: voice-call
description: "The bundled voice-call extension: an on-machine telephony plugin (Twilio, Telnyx, Plivo, mock) for an instance the operator runs themselves and can already reach from the internet. Load only to operate or debug that plugin on a self-hosted machine. Ringing someone or answering a number is the phone-lines skill."
tier: deferred
tags: [voice-call, plugin, self-hosted, twilio, telnyx, plivo, telephony, telephone, calls, ring]
metadata:
  {
    "player-one":
      {
        "emoji": "📞",
        "summary": "Operating the bundled voice-call extension, an on-machine telephony plugin (Twilio, Telnyx, Plivo, mock) for a self-hosted instance reachable from the internet. Ringing someone, answering a number or giving an agent a phone line is `phone-lines`, hosted or self-hosted.",
        "skillKey": "voice-call",
        "requires": { "config": ["plugins.entries.voice-call.enabled"] },
      },
  }
---

# Voice Call plugin

**Telephone calls go through `phone-lines`.** Load that skill for anything a person would call a phone call, inbound or outbound: ringing a contact, answering a number, giving an agent a phone line. It works the same on a hosted instance and a self-hosted one, and it needs no port and no tunnel.

This skill covers the bundled `voice-call` extension, which is a different thing: a telephony stack that runs inside the instance and terminates the provider's calls itself.

## Where it works

The extension serves its own inbound HTTP port on the machine running Player One, and the telephony provider has to reach that port directly. That is possible when the operator runs Player One on their own machine and has already made it reachable. On a hosted instance it cannot be made to work, so route the request to `phone-lines` rather than asking anyone to open a port, run a tunnel or point DNS.

Telnyx here places outbound calls. Twilio and Plivo handle both directions. `provider: "mock"` runs the flow with no network, for development.

## Operating it

Config lives under `plugins.entries.voice-call.config`: `provider`, `fromNumber`, and the provider's own credentials (`twilio.accountSid` / `authToken`, `telnyx.apiKey` / `connectionId`, `plivo.authId` / `authToken`).

```bash
1p voicecall call --to "+15555550123" --message "Hello from Player One"
1p voicecall status --call-id <id>
```

The `voice_call` tool takes `initiate_call` (message, to?, mode?), `continue_call` (callId, message), `speak_to_user` (callId, message), `end_call` (callId) and `get_status` (callId).
