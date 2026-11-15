---
name: ui-gateway
description: "The Admin Runtime page (/admin/gateway): the running runtime's connection details and live status, the Advanced and Development toggles, Prompt capture, Flush Caches, Restart Runtime and component versions. Load when the operator asks about restarting, versions, advanced mode or clearing caches."
tags: [runtime, gateway, restart, versions, version, advanced, development, toggles, prompt-capture, flush, caches, connection, session-key, language, status, read-only, dev, observe, restart-the-runtime, continue, installation]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F527"
disable-model-invocation: true
---

# Admin → Runtime (/admin/gateway)

What is running and what you can do to it. In the sidebar: Admin → Installation → Runtime. Top to bottom: Connection, System Versions, then Advanced.

## You can act on these

- **Flush Caches** -- the `oc_flush_model_caches` tool clears the model and provider caches (sign-in, catalogue, pricing) with no restart; the runtime re-reads on the next request. Reach for it when models or providers look stale or wrong after a sign-in or a plan change. The `heal-models-providers` skill has the wider picture.

## Informational -- the operator drives these

- **Connection** -- the Installation and Runtime addresses and a live status line ("Connected to ... (v...), N agents", or Reconnecting, Waiting for device approval, Connection failed). Those are read-only. **Session Key** and **Language** are two text boxes saved in this browser only; you cannot read or change them.
- **System Versions** -- runtime, UI, Fold, Voice and Search, plus the build commit and time. Visible to everyone, not behind Advanced, because it is the first thing to quote when reporting a problem. Read it out rather than guessing at a version.
- **Restart Runtime** -- a light restart: the runtime reconnects and reloads its config, the page briefly drops and comes back by itself, and chats resume. The button asks "Restart the runtime?" first and goes ahead on **Continue**. This is the ONLY runtime restart in the app. It is a button the operator presses; explain when it helps (after a config change that needs a reload) but never restart on your own initiative.
- **Advanced: On/Off** -- reveals Chat Index, System Logs and the Voice Harness in the Admin menu, and a **Prompt capture** switch on this page under the Advanced block. Prompt capture records every model call (the prompt, the tools loaded, the token counts) for the Observe page; it is off by default, costs disk and time while on, takes effect at once with no restart, and brings back the capture panels on an agent's Prompt tab. Turning Advanced off hides the switch without changing it. **Dev: On/Off** -- shown only on a build that allows it (not on production); it reveals Development Testing, and Observe too once prompt capture is also on. The two toggles are browser-local; you cannot flip them, but you can say where the switch is. Prompt capture is a setting of the instance that the owner writes here.

## Deep material

- The `heal-models-providers` skill -- stale model lists, provider failures, when flushing actually helps.
- The `ui-site` skill -- the instance's name, logo and app icon, which are on Admin → Branding.

Coverage is partial: the cache flush is a real tool call; the restart, the toggles and the versions are the operator's to press and read.
