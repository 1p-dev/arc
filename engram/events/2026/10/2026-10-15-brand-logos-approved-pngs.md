> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The approved logo PNGs: favicon, app icons, admin head, sign-in

Date: 2026-10-15. Topic: the operator's approved Player One logo PNGs replace the drawn marks in four places. Related: [2026-10-14-player-one-logos-and-sidekick-bridge.md](2026-10-14-player-one-logos-and-sidekick-bridge.md).

The operator approved a set of Player One logo PNGs on 2026-10-14 (red, navy and light logomarks at 285 x 273; navy and light wordmarks at 925 x 284) and asked for them to be used as they are, for now. Commit 141946dce8 put them in four places; the drawn icon from 12430406dd stays everywhere else (avatars, new-chat hero, Sidekick header, reconnect modal, assistant empty states, loaders). Lane notes: an internal plan.

## Where they are

- Favicon, apple-touch icon and PWA icons: built from the red logomark by `ui/scripts/generate-icons.mjs` into `ui/public/` (`favicon.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`). Transparent padding, except the apple-touch and maskable icons, which must be opaque and are padded with the mark's red (252, 36, 23).
- Admin sidebar head: `1p-logomark-light.png` in both themes. The admin menu sits on `--admin-surface`, dark slate in both themes, so a theme switch to the navy mark would have hidden it. The main sidebar shows no mark (ui-shell ruling 20).
- Sign-in and connect-approval screens: `1p-wordmark-light.png` on the navy surface, `1p-logomark-light.png` under a tenant's own logo.
- Paths: `ui/src/lib/brand-assets.ts`.

## How the favicon and app icons reach a browser

- `ui/index.html` links the favicon, apple-touch icon and manifest at `/__branding__/`, served by the runtime. For a site with no icon, the runtime falls back to the drawn SVG (`fallbackIconSvg`), which stays.
- `updateAppIcons` (`ui/src/lib/generate-icon.ts`) runs on mount, before the user has signed in too, and re-points the links. For a site with no icon that keeps the default name, it now links `/favicon.png` and `/apple-touch-icon.png`. It now updates every `link[rel="icon"]`: `index.html` has two, and only the first used to move, so a browser could keep showing the old one.
- The manifest is the runtime's alone. `buildWebManifest` lists the UI's `/icon-192.png`, `/icon-512.png` and `/icon-maskable-512.png` for a default-named site with no icon (`PRODUCT_MANIFEST_ICONS` in `runtime/src/branding/spec.ts`). The UI serves them at the root from the same commit.
- A manifest already on disk is only rewritten when the brand source hash changes. `MANIFEST_LAYOUT_VERSION` is now part of that hash: bump it whenever `buildWebManifest`'s output changes for the same brand, and every instance re-materialises once on its next boot reconcile. The bump to 2 does that once for every tenant, including the sharp transcode for tenants with a logo or icon.

## Gotchas

- `vite build` must run with `ui/` as the working directory (`pnpm --dir ui exec vite build ...`). Run from the repo root with `ui` as the root argument, PostCSS cannot find the Tailwind config and fails on `border-border`. A throwaway Vite config under `.local/` cannot import `vite` (no node_modules there).
- `npm --prefix ui exec -- vitest run ...` runs from the repo root and collects the `.local/` copies of the UI tests; use `pnpm --dir ui exec vitest run ...`.
- `platform-tests` typecheck shows 24 errors from stale node_modules (`player-one-test` linked where `player-one-test` is expected), from before this change.
- The 512 px icons are upscaled from a 285 px source and are slightly soft. Accepted for now (use the PNGs as they are); a larger approved source would sharpen them, by rerunning `ui/scripts/generate-icons.mjs` on it.

## Current retrieval

- an internal note
