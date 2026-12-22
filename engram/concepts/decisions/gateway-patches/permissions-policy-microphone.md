# permissions-policy-microphone

- **Source**: `src/gateway/http-common.ts`
- **Was**: `gateway-permissions-policy-microphone.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Allows microphone access from the control UI by changing `microphone=()` to `microphone=(self)` in the `Permissions-Policy` HTTP header.

## Why

The gateway's `setDefaultSecurityHeaders` sets `Permissions-Policy: camera=(), microphone=(), geolocation=()` which blocks `navigator.mediaDevices.getUserMedia({ audio: true })` in the control UI. The webchat audio recorder needs microphone access. Changing to `microphone=(self)` allows the control UI (same origin) to use the mic while still blocking cross-origin iframes.

## What it patches

`dist/gateway-cli-*.js` (the bundle containing `setDefaultSecurityHeaders`). Single string replacement.

## Idempotent

Yes. Checks for sentinel comment.

## Remove when

Upstream openclaw allows microphone in the Permissions-Policy for the control UI. Check: `grep 'microphone' runtime/src/gateway/security-headers.ts`.
