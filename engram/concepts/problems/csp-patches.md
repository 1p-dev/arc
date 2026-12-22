---
created: 2026-03-09
updated: 2026-10-19
---

# CSP policy

Player One owns the control-UI CSP in `runtime/src/gateway/control-ui-csp.ts`. `buildControlUiCspHeader` is the authority for the runtime response and the generated nginx image policy. Do not patch distribution files, restore retired patches or maintain an independent nginx policy. See an internal note for the serving and built-image verification contracts.

## Current policy and inline-script hashes

Scripts allow self, SHA-256 hashes of the actual inline script bodies and blob URLs for AudioWorklet processors. Script `unsafe-inline` is not part of the current policy: browsers ignore it alongside hashes, and the no-hash responses have no inline code to execute. Style `unsafe-inline` is a separate directive and remains allowed. Media and connect allow blob URLs; images allow self/data/https/blob. Framing the UI is denied by default, widened only on the declared Sidekick presentation routes with sanitised allowed ancestors. The UI's own frame-src permits self, blob previews and the Vimeo player, not arbitrary origins.

`computeInlineScriptHashes` uses `INLINE_SCRIPT_SCAN` to consume comments, style blocks and scripts in document order. Only nonempty scripts without src attributes are hashed, from their exact UTF-8 bodies. A script opener inside comment prose or a stylesheet is text, not executable markup; the scan also handles empty, alternate-ending and unterminated comments/styles. The earlier bare script regex started at a comment's literal opener and hashed through the real closing tag, leaving service-worker registration unpinned. That scanner defect is fixed; a historical blocked-registration observation is not today's standing limitation.

## The image smoke must read the same document

`scripts/ci/ui-image-framing-smoke.sh` independently repeated the bare-regex mistake after the runtime scanner had been fixed. It now follows the same comment/style-skipping scan and checks hashes against served identity, gzip and brotli bodies. A policy that is correct in source can still fail through nginx location/header inheritance, so unit parity is not a substitute for the running-image smoke.

The September 26 source records a green release battery followed by a failed v0.3.257 UI image because the smoke hashed comment text; v0.3.258 included the smoke fix. Check UI and Gateway image workflows as well as the battery before a release. A UI workflow run with a commit ref and no tag input verifies without publishing. Source chronology is retained in the September 25 cold-load and September 26 watch-image-builds notes; an internal note summarises their current serving implications.

## Historical patch record

The retired patches added script unsafe-inline and blob allowances for artifact iframes, AudioWorklet modules, media players and attachment previews. The current source retains needed blob allowances, not the old script unsafe-inline conclusion. Artifact-document policy and the control UI are distinct surfaces; see [[csp-artifact-inline-scripts]].

## CSP error patterns to know

- `media-src` not set -> falls back to `default-src 'self'` -> blocks `<video>` blob URLs
- `connect-src 'self' ws: wss: blob:` -> blocks any browser `fetch` to another origin while allowing WebSockets. Voice hit this on Kubernetes (the browser's `POST <VOICE_BOT_PUBLIC_URL>/start` and `/end` were refused, ending every call after a few hundred ms); the fix moved the voice-bot HTTP calls into the runtime (#903) and the operator ruled the policy stays tight, not widened to `https:`. Only the Kubernetes UI image serves this policy, so bare-metal hosts under the UI's own host never show it. See an internal note
- `connect-src 'self' ws: wss:` (without `blob:`) -> blocks fetch to blob URLs
- `img-src 'self' data: https:` -> blocks `<img>` blob URLs (attachment previews)
- `script-src` missing `blob:` -> blocks AudioWorklet modules loaded via `URL.createObjectURL` (voice pipeline)
- Browser extension noise to ignore: Bitwarden (`bootstrap-autofill-overlay.js`), MetaMask (`lockdown-install.js`), `runtime.lastError`

## Historical fork-era change (v2026.3.23)

In March 2026 the inherited code switched from bare script-src self to SHA-256 inline-script hashes, and an earlier fork patch appended unsafe-inline/blob to dynamic scriptSrc rather than replacing a static string. That is historical migration context, not current policy or an upstream-tracking workflow: Player One owns `runtime/`, and today's policy is described above.

## History
- 2026-03-09: CSP artifact inline scripts patch created
- 2026-03-11: CSP media-connect patch added; error pattern documentation
- 2026-03-20: CSP artifact inline patch upgraded to v2 -- adds `blob:` to script-src for AudioWorklet modules used by voice pipeline; handles in-place v1->v2 upgrade
- 2026-03-24: CSP patch reworked for v2026.3.23 -- upstream computes SHA-256 hashes; patch now appends to dynamic `scriptSrc` variable
