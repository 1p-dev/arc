---
created: 2026-04-28
updated: 2026-04-28
---
# Onboarding `setupCompletedAt` Loop

OpenClaw renamed `onboardingCompletedAt` to `setupCompletedAt` on 2026-03-24. The fork wrote the new key, but two plugin checks still looked for the old key, causing some tenants to re-enter onboarding after pod restarts.

## Failure Shape

`workspace-state.json` could contain `setupCompletedAt`, but boot-time cache and docker setup still reported onboarding incomplete. `BOOTSTRAP.md` was re-seeded on restart, and a hard refresh without localStorage hints exposed the server-side false answer.

The bug was masked for many tenants because BOOTSTRAP deletion, localStorage hints, or agent auto-heal paths hid it until a restart and cache miss lined up.

## Fix Pattern

- Use `setupCompletedAt` only. Do not carry the old key as fallback unless the operator explicitly asks for compatibility.
- While cached onboarding state is false, re-read server state on each `onboarding.status` call so completion during the same process lifetime is observed.
- Treat localStorage as a render-fast hint only; the server response must always override it.
- Refuse to wipe real user workspaces when `USER.md` or `engram/memory.md` has meaningful content.

## History

- 2026-04-28: Plugin boot cache, docker setup, BOOTSTRAP instructions, workspace cleanup guard, and UI bootstrap hint were fixed.
