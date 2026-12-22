# csp-media-connect

- **Source**: `src/gateway/control-ui-csp.ts`
- **Was**: `gateway-csp-media-connect.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Adds `media-src 'self' blob:`, expands `connect-src` to include `blob:`, and expands `img-src` to include `blob:` in the control UI CSP.

## Why

The workspace file viewer renders video/audio using blob URLs (created from base64 content) and signed direct URLs. Without an explicit `media-src`, `default-src 'self'` blocks blob-sourced `<video>`/`<audio>` elements. The `connect-src 'self' ws: wss:` also blocks fetch requests to blob URLs used by the file viewer. Image attachment previews use `blob:` object URLs which are blocked by `img-src 'self' data: https:`.

## What it patches

Same files as `csp-artifact-inline` -- `dist/gateway/control-ui-csp*.js` and bundled `gateway-cli-*.js`. Adds `media-src 'self' blob:` after `default-src`, appends `blob:` to `connect-src`, and appends `blob:` to `img-src`.

## Idempotent

Yes. Checks for sentinel comment.

## Remove when

Upstream openclaw adds `media-src`, `blob:` to `connect-src`, and `blob:` to `img-src` in `src/gateway/control-ui-csp.ts`.
