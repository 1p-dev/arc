---
name: ui-gateway
description: "The Admin Runtime page (/admin/gateway): the running runtime's connection details and live status, the Advanced and Development toggles, Prompt capture, Flush Caches, Restart Runtime and component versions. Load when the operator asks about restarting, versions, advanced mode or clearing caches."
tags: [runtime, gateway, restart, versions, version, advanced, development, toggles, prompt-capture, flush, caches, connection, session-key, language, status, read-only]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F527"
disable-model-invocation: true
---

# Admin → Runtime (/admin/gateway)

What is running and what you can do to it. Three sections, separated by rules: the connection, the component versions, and the advanced controls.

## You can act on these

- **Flush Caches** -- the `oc_flush_model_caches` tool clears the model and provider caches (sign-in, catalogue, pricing) with no restart; the runtime re-reads on the next request. Reach for it when models or providers look stale or wrong after a sign-in or a plan change. The `heal-models-providers` skill has the wider picture.

## Informational -- the operator drives these

- **Connection** -- the instance and runtime URLs, the session key and language, and live connection status with the agent count. Read-only here.
- **System Versions** -- runtime, UI, Fold, Voice and Search, plus the build commit and time. Visible to everyone, not behind Advanced, because it is the first thing to quote when reporting a problem. Read it out rather than guessing at a version.
- **Restart Runtime** -- a light restart: the runtime reconnects and reloads its config, the page briefly drops and comes back. This is the ONLY runtime restart in the app. It is a button the operator presses; explain when it helps (after a config change that needs a reload) but never restart on your own initiative.
- **Advanced toggle** -- reveals Chat Index, System Logs and the Voice Harness in the Admin menu, and a **Prompt capture** switch on this page under the Advanced block. Prompt capture records every model call (the prompt, the tools loaded, the token counts) for the Observe page; it is off by default, costs disk and time while on, takes effect at once with no restart, and Observe appears in the menu the moment it is on. Turning Advanced off hides the switch without changing it. **Development mode** -- reveals Observe (with prompt capture on) and Development Testing, and is build-gated (off on production). The two modes are browser-local switches; you cannot flip them, but you can say where the switch is. Prompt capture is a setting of the instance that the owner writes here.

## Deep material

- The `heal-models-providers` skill -- stale model lists, provider failures, when flushing actually helps.
- The `ui-site` skill -- the instance's name, logo and app icon, which are on Admin → Branding.

Coverage is partial: the cache flush is a real tool call; the restart, the toggles and the versions are the operator's to press and read.
