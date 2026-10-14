---
name: email-designer
parent: email-core
description: Hard-won fixes for responsive layout, dark-mode inversion, and cross-client rendering that break emails in ways the spec never warns you about.
metadata: {"player-one": {"emoji": "🎨", "always": false}}
disable-model-invocation: true
---

email-core covers structure, tables, inlining, and the send basics. This is the layer below that — the client-specific traps.

## Responsive: go fluid-hybrid, not media queries
Gmail webmail (desktop) ignores `@media` entirely; mobile Gmail honors it. So a media-query-only layout silently stays desktop-wide in a huge slice of inboxes. Build fluid-hybrid ("spongy") instead: blocks at `width:100%; max-width:600px`, columns as `display:inline-block; vertical-align:top; width:50%; max-width:300px` so they reflow by available space, not by breakpoint. Media queries become a progressive enhancement on top, not the mechanism.

Outlook (Word engine) ignores `max-width`. Wrap fluid blocks in MSO-only **ghost tables** with fixed pixel widths so Outlook gets a hard cap while everyone else stays fluid:
```html
<!--[if mso]><table role="presentation" width="600"><tr><td><![endif]-->
<div style="max-width:600px;margin:0 auto;">…</div>
<!--[if mso]></td></tr></table><![endif]-->
```
New Outlook (Chromium, rolling out through 2026) treats MSO comments as plain comments and ignores them — code the `<div>` so it stands alone without the ghost table.

## Dark mode: the inversion ladder
Clients sit in three buckets, and your control drops at each rung:
- **Respects `@media (prefers-color-scheme: dark)`** — Apple Mail (iOS/macOS), Outlook macOS, Outlook.com. Full control.
- **Partial invert** — Outlook.com / Outlook iOS+Android: darkens light backgrounds, leaves dark ones; does NOT invert borders (light borders survive on now-dark cards → visible boxes). Targetable via `[data-ogsc]` / `[data-ogsb]` duplicate rules.
- **Full invert, zero control** — Outlook 2021/365 Windows, Windows Mail, Gmail app iOS. They flip everything, including your intentional dark backgrounds back to light, with injected `!important`.

Non-obvious traps:
- Pure `#ffffff` / `#000000` trigger the most aggressive auto-inversion. Use `#FFFFFE` / `#000001` (or off-shades like `#FAFAFA` / `#222222`) to dodge it where you can't target.
- Transparent PNGs with dark artwork vanish on dark backgrounds. Add a light stroke/glow, or ship a dark variant and swap via `display:none/block !important` inside the media query.
- Image swap only works in Outlook.com when images are **linked**, not embedded.
- Duplicate every dark rule with `[data-ogsc]` prefixes — that's the only handle on Outlook Android.
- Set both meta + CSS so Apple Mail doesn't half-invert: `<meta name="color-scheme" content="light dark">` and `<meta name="supported-color-schemes" content="light dark">`.

## Cross-client landmines
- **Gmail 102KB clip** — past ~102KB raw HTML, Gmail truncates and shows "[Message clipped]," cutting tracking pixels and unsubscribe. Stay well under.
- A single `background-image:url()` anywhere in a `<style>` block makes Gmail strip the **entire** block. Isolate backgrounds inline or via VML.
- **Yahoo `!important` space bug**: `display:none!important` works, `display:block !important` (with the space) gets stripped — so dark-mode show/hide swaps silently fail. Omit the space.
- Yahoo turns `height` into `min-height`; Samsung uses HTML `width=` attributes (not CSS) for the viewport. Always pair CSS dimensions with matching HTML attributes.
- Set `mso-line-height-rule:exactly` on text cells or Outlook adds phantom leading.

Go deeper: Email on Acid — "A Fluid Hybrid Design Primer" (the spongy mechanics); Litmus — "The Ultimate Guide to Dark Mode for Email Marketers" (the inversion matrix and data-ogsc targeting).
