---
name: ui-site
description: "The Admin → Branding tab: instance branding (name, logo, accent colour), the workspace user name, the Advanced/Development toggles, and maintenance actions (flush model caches, restart gateway). The config-safety skill governs any branding/name write; the heal-models-providers skill covers the cache flush."
parent: ui-admin
metadata:
  openclaw:
    emoji: "\U0001F3A8"
disable-model-invocation: true
---

# Admin → Branding

How the instance presents itself: its name, logo and accent colour, the light/dark theme, and the name the operator goes by in the workspace. The Advanced and Development toggles, Flush Caches, Restart Gateway and the component versions are on **Admin → Gateway**, not here.

## You can act on these

- **Branding** -- the instance name, accent colour, and two separate brand images: the **display logo** (a proportional wordmark, kept at its own aspect ratio -- shown on the login screen, the dashboard's branding card, the top-bar fallback, and share images) and the **app icon** (always cropped square -- the browser tab and installed-app icon). Each image uploads and saves on its own, so changing one never touches the other; the image uploads themselves happen on the page. The name and colour are server-side config you can change: the `config-safety` skill governs the write (state exactly what you will set, get a yes, then write). Talk to the operator about "your instance's name, logo and colour", not config keys.
- **Workspace user name** -- the display name for the operator on this instance; same config path, same confirm-before-write rule.
- Providers -- `/admin/providers`
- Models default chain -- `/admin/models`
- Search Index -- `/admin/search`
- Fold -- `/admin/fold`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-safety` skill -- the confirm-before-write contract for any config change.
- The `heal-models-providers` skill -- when to flush caches and what else to check.

## Not on this page

Flush Caches, Restart Gateway, the Advanced and Development toggles and the component versions all live on **Admin → Gateway** (`/admin/gateway`). Send the operator there rather than describing them as if they were here.
