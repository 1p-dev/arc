---
created: 2026-10-19
updated: 2026-10-19
---

# Web pictures store

The runtime fetches every picture the web tools find, once, and serves it from the instance's own origin. Cards built from research draw pictures through it. Brave's thumbnails and icons on `imgs.search.brave.com` answered 403 to the operator's browser (the same addresses answered 200 to a server request), and most pages `web_fetch` read carried no `og:image`, so agents either dropped pictures or put dead addresses on a card. Design context: an internal plan (this is a lighter form of its deferred "server copy" design: no re-encode, no signed map).

## How it works

- `runtime/src/web-pictures/store.ts` (`createWebPictures`, `keep`) handles every `thumbnail` and `logo` on a `web_search` result (`keepSearchPictures` in `runtime/src/agents/tools/web-search.ts`) and every `web_fetch` `preview` (`keepPreview` in `web-fetch.ts`). One store per `createPlayerOneTools`, shared by both tools.
- It fetches through the web tools' strict SSRF guard and keeps a picture only when it is a 200 `image/*` (never SVG), at most 2 MB, within 5 s, and it sniffs as JPEG, PNG, GIF or WebP (`web-pictures/image-info.ts`). The agent receives `https://<PLAYER_ONE_PUBLIC_URL origin>/__avatars__/web/<key>/<name>.<ext>`. A picture that does not keep is left out of the tool result, so a card never carries a dead address.
- `web_fetch` also falls back to the article's first real photo (`extractContentImages` in `web-fetch-utils.ts`, `contentPreviewCandidates` in `web-fetch.ts`), never a logo, icon, avatar or share button, and measures every preview on its bytes (200 px short side).
- Without an https public origin (local dev) the store is inactive and the tools behave as before.

## Storage and route

- Files are `<state>/cache/web-pictures/<32 hex key>.<ext>`. The key is an HMAC of the source address under a `.key` file in that folder, so the public route is not an oracle of what was fetched. `state/cache` is `leave` in the backup census, so a move or restore does not carry the cache and stored addresses name the old origin.
- The route is `runtime/src/web-pictures/route.ts`, dispatched from `createAgentAvatarHttpHandler` in `runtime/src/gateway/player-one-http/routes.ts`. It is public (no sign-in) because the address is stored in transcripts and cards and a signed URL never is (seam S10). It sits under `/__avatars__` because staging-host's Traefik forwards only enumerated prefixes and `/__avatars__` already reaches the gateway everywhere.
- Do not put anything long-lived under `<state>/media`: `cleanOldMedia` reaps files in the top-level folders there at two minutes even when not recursive.

## Bounds

40 new pictures and 40 icons per run; 12 fetches at once per process; a week's lifetime from last use (renewed by use, enforced by the route); a 256 MB folder ceiling kept at write time, never evicting a picture kept in the last ten minutes.

## Gotchas

- `imgs.search.brave.com` is an imgproxy: the trailing path segments are the source URL in base64url split by `/`. The store reads it only to name the kept file.
- `runtime/vitest.config.ts` has `unstubEnvs: true`: `vi.stubEnv` in `beforeAll` is undone before the first test runs. Stub in `beforeEach`.
- Readability strips `class` attributes unless `keepClasses: true`; `web_fetch` sets it so picture class names (`author-avatar`, `site-logo`) survive, and the extracted text still drops all attributes.
- The commit secret scan flags a variable named `secret` next to an assignment; name it for what it is (`folderKey`).

## Open

Live proof after the merge (a fresh research chat; tool results must carry `/__avatars__/web/...` addresses and the card must draw them). Brave's `thumbnail.original` is not used yet (200 px thumbnails are small).

Evidence: [web pictures store](../../events/2026/10/2026-10-10-web-pictures-store.md). Related: [assistant media rendering](../problems/assistant-media-rendering.md).
