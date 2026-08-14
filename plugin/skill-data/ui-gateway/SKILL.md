---
name: ui-gateway
description: "The Admin → Gateway page (/admin/gateway): the running gateway's connection details and live status, the Advanced and Development toggles, Flush Caches, the single Restart Gateway in the app, and read-only component versions. Branding lives on Admin → Branding; the heal-models-providers skill fixes stale model lists."
parent: ui-admin
metadata:
  openclaw:
    emoji: "\U0001F527"
disable-model-invocation: true
---

# Admin → Gateway (/admin/gateway)

What is running and what you can do to it. Three sections, separated by rules: the connection, the component versions, and the advanced controls.

## You can act on these

- **Flush Caches** -- the `oc_flush_model_caches` tool clears the model and provider caches (sign-in, catalogue, pricing) with no restart; the gateway re-reads on the next request. Reach for it when models or providers look stale or wrong after a sign-in or a plan change. The `heal-models-providers` skill has the wider picture.

## Informational -- the operator drives these

- **Connection** -- the instance and gateway URLs, the session key and language, and live connection status with the agent count. Read-only here.
- **System Versions** -- gateway, UI, Fold, Voice and Search, plus the build commit and time. Visible to everyone, not behind Advanced, because it is the first thing to quote when reporting a problem. Read it out rather than guessing at a version.
- **Restart Gateway** -- a light restart: the gateway reconnects and reloads its config, the page briefly drops and comes back. This is the ONLY gateway restart in the app. It is a button the operator presses; explain when it helps (after a config change that needs a reload) but never restart on your own initiative.
- **Advanced toggle** -- reveals Search Index, System Logs and the Voice Harness in the Admin menu. **Development mode** -- reveals Observe and Development Testing, and is build-gated (off on production). Both are browser-local switches; you cannot flip them, but you can say where the switch is.

## Deep material

- The `heal-models-providers` skill -- stale model lists, provider failures, when flushing actually helps.
- The `ui-site` skill -- the instance's name, logo and colours, which are on Admin → Branding.

Coverage is partial: the cache flush is a real tool call; the restart, the toggles and the versions are the operator's to press and read.
