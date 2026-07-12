# EasyClaw Guidelines

EasyClaw is the Easy platform's hard fork of OpenClaw, vendored into this
repository (see [README.md](README.md) for history and licence). It is our own
gateway codebase: change it directly, no upstream rebases, no patch discipline.
Read the repository root [AGENTS.md](../AGENTS.md) first; this file adds only
easyclaw-specific rules.

The npm package name stays `openclaw` even though the directory is
`easyclaw/`. Never rename the package: `openclaw/plugin-sdk` imports, the
runtime jiti alias, install paths and state-dir conventions key off it.

## Structure

- Source: `src/` (gateway in `src/gateway`, agent runtime in `src/agents`,
  CLI in `src/cli`/`src/commands`, infra in `src/infra`, media in `src/media`).
- Tests: colocated `*.test.ts`. Excluded from the Docker build context.
- Plugins ("extensions"): workspace packages under `extensions/*`. Keep
  plugin-only deps in the extension `package.json`, not the root.
- Built output: `dist/` (via `pnpm build`).

## Build, test, develop

- Install: `pnpm install` (Node 22+; pnpm version pinned via `packageManager`).
- Build: `pnpm build`. Type-check: `pnpm tsgo`. Lint/format: `pnpm check`,
  `pnpm format:fix`.
- Tests: `pnpm test` (vitest). Targeted: `pnpm test -- <path> [-t "name"]` —
  use the wrapper, not raw vitest (it routes config/profile/pools). Memory
  pressure: `OPENCLAW_TEST_PROFILE=low OPENCLAW_TEST_SERIAL_GATEWAY=1 pnpm test`.
- Run gateway from source: `pnpm gateway:dev` (or `gateway:watch`).
- If you change the config schema or the public plugin SDK surface, regenerate
  the matching baseline: `pnpm config:docs:gen` / `pnpm plugin-sdk:api:gen`.

## Code rules (kept from upstream — they still hold)

- TypeScript ESM, strict typing, no `@ts-nocheck`, no `no-explicit-any`
  disables. Oxlint + Oxfmt.
- American spelling in code, comments and docs inside `easyclaw/` (matches the
  existing half-million LOC; the rest of the repository uses British English).
- Do not mix `await import("x")` and static `import ... from "x"` for the same
  module in production paths; use a `*.runtime.ts` boundary for lazy loading,
  and check `pnpm build` output for `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings.
- Extension boundaries: extension production code imports only
  `openclaw/plugin-sdk/<subpath>` plus its own local barrels — never core
  `src/**`, `src/plugin-sdk-internal/**`, or another extension's `src/**`.
  Add a public SDK subpath when a new seam is needed.
- No prototype-mutation class composition; use explicit inheritance or helper
  composition.
- A2UI bundle hash (`src/canvas-host/a2ui/.bundle.hash`) is generated — only
  regenerate via `pnpm canvas:a2ui:bundle`.
- Messaging channels: when refactoring shared logic (routing, allowlists,
  pairing, command gating), consider all channels — core (`src/telegram`,
  `src/web` WhatsApp, `src/channels`, `src/routing`) and `extensions/*`.
- Never send streaming/partial replies to external messaging surfaces
  (WhatsApp, Telegram); only final replies.
- System transcript entries — the one way to record NON-conversational content
  in the transcript. Anything that is not a plain end-user turn — system events
  (errors, rate limits, aborts, restarts, model fallback, notices) AND
  agent-facing context that the model should read but the user should NOT see as
  a chat bubble (inbound sender/thread metadata, mid-turn envelopes, injected
  runtime notes) — goes through `appendSystemEntry({ type, text, forwardToModel,
  severity? })` in `gateway/system-entry.ts` (types + forwarding policy in
  `sessions/system-entry.ts`). It persists as a `role: "user"` message tagged
  `provenance.kind = "internal_system"` + `openclawSystem` meta and a `[system]`
  text prefix, so: the UI renders it as a system card (not a user bubble), the
  model sees it only when `forwardToModel` is true (and keeps seeing it on
  replay, unlike a per-turn wrapper stripped at display time), and readers never
  treat it as an end-user instruction. Do NOT instead embed agent-only context
  inside a visible user turn (it leaks into the UI and every raw-transcript
  surface) or invent a new record type (breaks the parentId chain / compaction).

## What changed vs upstream conventions

- No upstream PR/release/changelog workflows, no `scripts/committer` (use
  scoped `git add <paths>` per the root AGENTS.md), no CODEOWNERS gates, no
  mobile/macOS apps, no Control UI, no bundled skills tree, no docs i18n.
- Versioning: `package.json` is stamped by the Docker build
  (`scripts/write-build-info.ts`); no other version locations exist any more.
- CI: the repository root workflows build the gateway image from this
  directory. There is no separate easyclaw CI.
