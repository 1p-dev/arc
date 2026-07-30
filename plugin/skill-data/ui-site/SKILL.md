---
name: ui-site
description: "The Settings → Site tab: instance branding (name, logo, accent colour), the workspace user name, the Advanced/Development toggles, and maintenance actions (flush model caches, restart gateway). The config-safety skill governs any branding/name write; the heal-models-providers skill covers the cache flush."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F3A8"
disable-model-invocation: true
---

# Settings → Site

The instance's own settings and a couple of maintenance buttons. What you can do for the operator splits cleanly:

## You can act on these

- **Branding** -- the instance name, accent colour, and two separate brand images: the **display logo** (a proportional wordmark, kept at its own aspect ratio -- shown on the login screen, the dashboard's branding card, the top-bar fallback, and share images) and the **app icon** (always cropped square -- the browser tab and installed-app icon). Each image uploads and saves on its own, so changing one never touches the other; the image uploads themselves happen on the page. The name and colour are server-side config you can change: the `config-safety` skill governs the write (state exactly what you will set, get a yes, then write). Talk to the operator about "your instance's name, logo and colour", not config keys.
- **Workspace user name** -- the display name for the operator on this instance; same config path, same confirm-before-write rule.
- **Flush Caches** -- the `oc_flush_model_caches` tool clears the model and provider caches (sign-in, catalogue, pricing) with no restart; the gateway re-reads on the next request. Reach for it when models or providers look stale or wrong after a sign-in or plan change -- the `heal-models-providers` skill has the wider picture.

## These are the operator's, not yours

- **Restart Gateway** -- a light restart (the gateway reconnects and reloads its config; the page briefly drops and comes back). It is a button the operator presses. Explain when it helps (after a config change that needs a reload) but do not restart on your own initiative.
- **Advanced toggle** -- reveals the Search diagnostic tab. **Development mode** -- reveals the Gateway and Development Testing tabs and developer items, and is build-gated (off on production). Both are browser-local switches; you cannot flip them, but you can tell the operator where the switch is. Fold is always available under Manage > Advanced.
- **Version display** -- read-only component versions (gateway, Fold, voice, search, UI).

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Providers -- `/settings/providers`
- Models default chain -- `/settings/models`
- Search index -- `/settings/search`
- Fold -- `/manage/fold`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-safety` skill -- the confirm-before-write contract for any config change.
- The `heal-models-providers` skill -- when to flush caches and what else to check.
