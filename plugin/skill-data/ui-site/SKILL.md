---
name: ui-site
description: "The Settings → Site tab: instance branding (name, logo, accent colour), the workspace user name, the Advanced/Development toggles, and maintenance actions (flush model caches, restart gateway). Load config-safety before any branding/name write, heal-models-providers for the cache flush."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F3A8"
disable-model-invocation: true
---

# Settings → Site

The instance's own settings and a couple of maintenance buttons. What you can do
for the operator splits cleanly:

## You can act on these

- **Branding** -- the instance name, logo / wordmark, and accent colour. These
  are server-side config, so you can change them: load `config-safety` first,
  state exactly what you will set, get a yes, then write. Talk to the operator
  about "your instance's name, logo and colour", not config keys.
- **Workspace user name** -- the display name for the operator on this instance;
  same config path and the same confirm-before-write rule.
- **Flush Caches** -- clears the model and provider caches (sign-in, catalogue,
  pricing) with no restart; the gateway re-reads from disk on the next request.
  This is the `oc_flush_model_caches` tool. Reach for it when models or
  providers look stale or wrong after a sign-in or plan change -- see
  `heal-models-providers`.

## These are the operator's, not yours

- **Restart Gateway** -- a light restart (the gateway reconnects and reloads its
  config; the UI socket drops and comes back). It is a button the operator
  presses. Explain when it helps (after a config change that needs a reload) but
  do not restart on your own initiative.
- **Advanced toggle** -- reveals the Search and Fold diagnostic tabs (always
  available, including on deployed instances). **Development mode** -- reveals
  the Gateway tab and developer items, and is build-gated (off on production).
  Both are browser-local switches; you cannot flip them, but you can tell the
  operator where the switch is.
- **Version display** -- read-only component versions (gateway, Fold, voice,
  search, UI).

## Tools and events

- Config write tools for branding / workspace name -- always behind
  `config-safety`.
- `oc_flush_model_caches` -- the "Flush Caches" button's equivalent.
- No live events on this tab; nothing here updates from a tool you call.

## Deep material

- `config-safety` -- the confirm-before-write contract for any config change.
- `heal-models-providers` -- when to flush caches and what else to check.
