> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Web pictures: the runtime fetches every picture the web tools find and serves it from its own origin

Date: 2026-10-10. Lane `web-pictures` (an internal plan), branch `lane/web-pictures`, not merged or deployed at the time of writing.

## The problem

Cards built from research drew no pictures (an internal plan, status after round 13): Brave's thumbnails and icons on `imgs.search.brave.com` answer 403 to the operator's browser, and most pages `web_fetch` read carried no `og:image`, so `preview` was absent. Agents either dropped pictures or put dead addresses on the card. Note: the same Brave addresses answer 200 to a server request from this box and from dev-host, with or without a browser's headers.

## How it works now

- `runtime/src/web-pictures/store.ts` (`createWebPictures`, `keep`): every `thumbnail` and `logo` on a web_search result (`keepSearchPictures` in `agents/tools/web-search.ts`) and every web_fetch `preview` (`keepPreview` in `agents/tools/web-fetch.ts`) is fetched once by the runtime through the web tools' strict SSRF guard, kept only when it is a 200 `image/*` (never SVG), at most 2 MB, in 5 s, and sniffs as JPEG/PNG/GIF/WebP (`web-pictures/image-info.ts`), and handed to the agent as `https://<PLAYER_ONE_PUBLIC_URL origin>/__avatars__/web/<key>/<name>.<ext>`. A picture that does not keep is left out of the tool result.
- Files: `<state>/cache/web-pictures/<32 hex key>.<ext>`; the key is an HMAC of the source address under `.key` in that folder (so the public route is not an oracle of what was fetched). `state/cache` is `leave` in the backup census.
- Route: `runtime/src/web-pictures/route.ts`, dispatched from `createAgentAvatarHttpHandler` in `gateway/player-one-http/routes.ts`, public (no sign-in) because the address is stored in transcripts and cards and a signed URL never is (seam S10). Under `/__avatars__` because staging-host's Traefik only forwards enumerated prefixes (an internal note) and `/__avatars__` already reaches the gateway everywhere.
- web_fetch also falls back to the article's first real photo (`extractContentImages` in `web-fetch-utils.ts`, `contentPreviewCandidates` in `web-fetch.ts`), never a logo, icon, avatar or share button, and measures every preview on its bytes (200 px short side).
- Bounds: 40 new pictures and 40 icons per run (one store per `createPlayerOneTools`, shared by both tools); 12 fetches at once per process; a week's lifetime from last use (renewed by use, enforced by the route); a 256 MB folder ceiling kept at write time, never evicting a picture kept in the last ten minutes.
- Without an https public origin (local dev) the store is inactive and the tools behave as before.

## Gotchas found on the way

- `runtime/vitest.config.ts` has `unstubEnvs: true`: `vi.stubEnv` in `beforeAll` is undone before the first test runs. Stub in `beforeEach`.
- Readability strips `class` attributes unless `keepClasses: true`; web_fetch now sets it so picture class names (`author-avatar`, `site-logo`) survive. The extracted text drops all attributes, so output is unchanged.
- The commit secret scan flags a variable named `secret` next to an assignment; name it for what it is (`folderKey`).
- `imgs.search.brave.com` is an imgproxy: the trailing path segments are the source URL in base64url split by `/`. The store reads it only to name the kept file.
- The media cleanup (`cleanOldMedia`) reaps files inside top-level folders of `<state>/media` at two minutes even when not recursive, so nothing long-lived can live under `media/`.

## Open

Live proof on dev-host after the merge (a fresh research chat; tool results must carry `https://<dev-host>/__avatars__/web/...` and the card must draw them). Brave's `thumbnail.original` is not used yet (200 px thumbnails are small). A move or restore does not carry the cache, and stored addresses name the old origin.

## Current retrieval

- [Web pictures store](../../../concepts/projects/web-pictures-store.md)
- [Assistant media rendering](../../../concepts/problems/assistant-media-rendering.md)
- Design context: an internal plan (this is a lighter form of its deferred "server copy" design) and an internal note (Traefik prefix enumeration).
