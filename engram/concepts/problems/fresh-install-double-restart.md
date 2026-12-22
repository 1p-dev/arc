---
created: 2026-03-24
updated: 2026-03-24
---

# Fresh Install Double-Restart Bug

On a fresh Docker install (no localStorage, clean volumes), adding a provider for the first time caused the site to restart and lose the credentials, sending the user back to the provider setup screen.

## Root causes (three interacting bugs)

### 1. SetupGate React tree remount

`SetupGate.tsx` rendered children differently when connected (`<Fragment>{children}</Fragment>`) vs overlay (`<div className="opacity-40">{children}</div>`). Moving children between Fragment and div caused React to remount them, wiping ProviderSetupScreen's "restarting" phase state back to "select".

**Fix:** always render children inside `Fragment > div > children` in both states, keeping the React tree stable.

### 2. Readiness null-reset on disconnect

`useGatewayReadiness.ts` reset `hasModels` to `null` on disconnect. With no localStorage cache (fresh install), this unmounted ProviderSetupScreen and showed CheckingScreen instead. On reconnect, a race with `onboard.status` could return `false` before the plugin fully loaded the new config.

**Fix:** keep current readiness values on disconnect; the live `runCheck` on reconnect updates them with fresh data.

### 3. Cross-volume Docker symlink write loss (the real data loss)

`writeCredentialToAllAgents` in `onboard-auth.ts` wrote to `/data/state/agents/default/agent/auth-profiles.json`, which is a symlink to `/home/node/.openclaw/agents/default/agent/auth-profiles.json`. These paths live on DIFFERENT Docker volumes (`.docker-volumes/state` and `.docker-volumes/openclaw`). Writing through a cross-volume symlink in Docker creates a new regular file at the symlink location instead of updating the target. On container restart, `docker-setup.mjs` recreated the symlinks, replacing the regular file with a symlink pointing back to the empty canonical.

**Fix:** write directly to `~/.openclaw/agents/default/agent/` (the canonical path), bypassing the cross-volume symlink. Also added `fs.openSync` + `fs.writeSync` + `fs.fsyncSync` in `saveAuthStore` to guarantee disk flush before SIGUSR1.

## Key debugging insight

The bug only manifested on fresh volumes because on subsequent runs, the canonical file already contained credentials from a previous session. The current OAuth write was ALWAYS lost -- it just didn't matter when old credentials already existed.

## Additional fixes

- Polling recheck in ProviderSetupScreen (every 2s while in "restarting" phase) to detect credentials even if the first check misses them
- `VITE_AUTH_MODE` build arg added to `docker-compose.yml` for local Docker direct mode
- Traefik WebSocket routing fix in `docker-compose.override.yml` (/ws path-based instead of header-only matching)

## Files changed

- `ui/src/components/setup/SetupGate.tsx` -- stable React tree structure
- `ui/src/gateway/useGatewayReadiness.ts` -- no null-reset on disconnect
- `ui/src/components/setup/ProviderSetupScreen.tsx` -- polling recheck
- `plugin/src/onboard-auth.ts` -- canonical path write + fsync

## Local Docker testing

- `ops/deploy/docker-compose.yml` + `ops/deploy/docker-compose.override.yml` (external Traefik)
- `ops/deploy/.env`: `VITE_AUTH_MODE=none` for direct gateway connection
- Access at `https://agency.localhost` (requires external Traefik with TLS on `websecure` entrypoint)
- Gateway WS: `wss://agency.localhost/ws`

## History

- 2026-03-24: Diagnosed three-bug interaction and deployed fixes
