---
name: ui-site
description: "The Admin → Branding page, in two tabs: Site (instance name and description, display logo and app icon, topbar/accent/topbar-icon colours, theme) and User (the operator's own name, role and avatar). The config-safety skill governs any branding/name write. Toggles, cache flush, restart and versions live on Admin → Gateway, which the ui-gateway skill covers."
parent: ui-admin
metadata:
  openclaw:
    emoji: "\U0001F3A8"
disable-model-invocation: true
---

# Admin → Branding

How the instance presents itself, in two tabs: **Site** (`/admin/branding`) holds the instance's name and description, its two brand images, the three colours, and the theme; **User** (`/admin/branding/user`) holds the operator's own name, role badge and avatar. The Advanced and Development toggles, Flush Caches, Restart Gateway and the component versions are on **Admin → Gateway**, not here.

## You can act on these

- **Branding** -- the instance name, accent colour, and two separate brand images: the **display logo** (a proportional wordmark, kept at its own aspect ratio -- shown on the dashboard's branding card and used for the link-preview image; the sign-in screen is deliberately Easy's own mark and does not follow it) and the **app icon** (always cropped square -- the browser tab favicon, the apple-touch icon and the installed-app icon). Each image uploads and saves on its own, so changing one never touches the other; the image uploads themselves happen on the page. The name and colours are server-side config you can change: the `config-safety` skill governs the write (state exactly what you will set, get a yes, then write). Talk to the operator about "your instance's name, logo and colour", not config keys.

The page is three sections under Site: **Identity** (name, description, the two images and a live app preview), **Colours** (topbar, topbar icons, accent), then **Theme**. Identity and Colours share one **Save branding**; Theme is browser-local, applies immediately and saves nothing, which is why it sits after that button. Topbar icons only overrides the automatic black-or-white contrast choice the topbar colour makes.
- **Profile and workspace user name** (User tab) -- the operator's profile and the display name they go by on this instance; same config path, same confirm-before-write rule.

## Related places

Common destinations from here, shown to the operator as readable labels, never bare paths; or use the `page.navigate` panel command when they ask to be taken there:

- Gateway (toggles, cache flush, restart, versions) -- `/admin/gateway`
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
