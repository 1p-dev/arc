# Runtime Guidelines

The runtime is Player One's own runtime codebase, vendored into this repository (see [README.md](README.md) for its origin and licence). Change it directly: no upstream rebases, no patch discipline. Read the repository root [AGENTS.md](../AGENTS.md) first; this file adds only runtime-specific rules.

The npm package is `player-one` and the directory is `runtime/`. Import the plugin SDK as `player-one/plugin-sdk/<subpath>`. The package name lives in `src/canon/package-name.ts` (`PLAYER_ONE_PACKAGE_NAME`); do not restate it.

## Structure

- Source: `src/` (gateway in `src/gateway`, agent runtime in `src/agents`, CLI in `src/cli`/`src/commands`, infra in `src/infra`, media in `src/media`).
- Tests: colocated `*.test.ts`. Excluded from the Docker build context.
- Plugins ("extensions"): workspace packages under `extensions/*`. Keep plugin-only deps in the extension `package.json`, not the root.
- Built output: `dist/` (via `pnpm build`).

## Build, test, develop

- Install: `pnpm install` (Node 22+; pnpm version pinned via `packageManager`).
- Build: `pnpm build`. Type-check: `pnpm tsgo`. Lint/format: `pnpm check`, `pnpm format:fix`.
- **General rule: prefer the lightest mechanism that answers the question.** Heavy operations (`pnpm build`, whole test suites, anything that runs for minutes) are the exception, not the routine: verify with `pnpm tsgo` plus the specific test files a change touches (batched into one vitest invocation) and reach for a build only when something genuinely consumes `dist/` -- plugin-loader paths picking up bundled-extension edits (they execute `dist/extensions/*`, see dev-skills/router-testing) and release/deploy flows.
- Tests: `pnpm test` (vitest). Targeted: `pnpm test -- <path> [-t "name"]` — use the wrapper, not raw vitest (it routes config/profile/pools). Memory pressure: `PLAYER_ONE_TEST_PROFILE=low PLAYER_ONE_TEST_SERIAL_GATEWAY=1 pnpm test`.
- Run runtime from source: `pnpm gateway:dev` (or `gateway:watch`).
- If you change the config schema or the public plugin SDK surface, regenerate the matching baseline: `pnpm config:docs:gen` / `pnpm plugin-sdk:api:gen`.

## Code rules (kept from upstream — they still hold)

- TypeScript ESM, strict typing, no `@ts-nocheck`, no `no-explicit-any` disables. Oxlint + Oxfmt.
- `tsconfig.json` sets `strict`, without `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` or `noImplicitOverride`, and oxlint only warns on `any`. New and changed code adds no `any` and no `as` or non-null `!` whose only job is to silence the checker; an assertion that states a fact the compiler cannot see carries a comment saying why. A value stays `unknown` until its boundary has parsed it, and a new exported function declares its return type. Existing `any` is not swept as part of a change. Detail: [code-shape](../dev-skills/code-shape/SKILL.md).
- Validate once, at the boundary, with the library that boundary already uses: zod for config and its writes (`src/config/zod-schema.*.ts`), TypeBox for tool parameters and the gateway protocol (`src/gateway/protocol/schema/`, compiled with Ajv), Ajv for plugin config and A2UI JSON Schemas. Inside, trust the parsed type and do not check it again. Add no other validation library.
- Gateway and shared run code log through `createSubsystemLogger` (`src/logging/subsystem.ts`), and a line something counts uses the tagged logger (`src/logging/tagged-log.ts`) with a stable `evt=` name. `console.*` and `defaultRuntime.log` are for CLI command output. Detail: [logging](../dev-skills/logging/SKILL.md).
- American spelling in code, comments and docs inside `runtime/` (matches the existing half-million LOC; the rest of the repository uses British English).
- Do not mix `await import("x")` and static `import ... from "x"` for the same module in production paths; use a `*.runtime.ts` boundary for lazy loading, and check `pnpm build` output for `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings.
- Extension boundaries: extension production code imports only `player-one/plugin-sdk/<subpath>` plus its own local barrels — never core `src/**`, `src/plugin-sdk-internal/**`, or another extension's `src/**`. Add a public SDK subpath when a new seam is needed.
- No prototype-mutation class composition; use explicit inheritance or helper composition.
- Messaging channels: when refactoring shared logic (routing, allowlists, pairing, command gating), consider all channels — core (`src/telegram`, `src/web` WhatsApp, `src/channels`, `src/routing`) and `extensions/*`.
- Never send streaming/partial replies to external messaging surfaces (WhatsApp, Telegram); only final replies.
- Message content never reaches logs, at any level, verbose and debug included: not the text, captions, transcripts, quoted or forwarded text, reply text, attachment file names or contact details (an email address is logged as its domain), not a search query or brief built from them (log `queryLen=`), and never a raw update or payload. Log ids, chat and message ids, types, sizes, timings and routing metadata only; `formatMessageLogSummary` (`player-one/plugin-sdk/channel-inbound`) writes the usual inbound line and measures the body instead of printing it. `src/channels/message-log-privacy.guard.test.ts` scans the whole runtime (`src/` and every extension) for the common leaks; most channels also have a sentinel test that feeds a message through their inbound path with verbose logging on (`test/helpers/extensions/log-capture.ts`), and a channel whose logging you change should get one. Operator ruling 2026-09-26.
- Nothing volatile in the cached prompt prefix: a value that can differ between two turns of one session (presence, status, counters, modes) never goes in the system prompt or the tools array. It rides `appendTrailingModelContext` (the after-the-breakpoint tail) or an append-only system entry. Operator ruling 2026-09-11; see `engram/concepts/decisions/nothing-volatile-in-the-cached-prompt.md`.
- System transcript entries are the one way to record non-conversational content in the transcript. This covers system events (errors, rate limits, aborts, restarts, model fallback, notices) and agent-facing context such as inbound metadata, mid-turn envelopes, and injected runtime notes. Write them through `appendSystemEntry({ type, text, severity? })` in `gateway/system-entry.ts`. They persist as `role: "user"` messages tagged with `provenance.kind = "internal_system"`, `playerOneSystem` metadata, and a stored `[system]` prefix. Every valid typed entry reaches the model except superseded keyed entries that explicitly opt into bounded model history with `rollupKey` plus `modelContextLimit`, and centrally classified widget-mirrored duplicates such as the voice-interruption mirror. The wire adapter keeps the newest entries up to a limit, omits those explicit duplicates, and labels each survivor `[System message]`; the first visible entry in a session or after a compaction boundary also explains that the operator interface may omit these messages for convenience. The UI hides them by default and renders only types with an explicit converter or card; never use a catch-all raw system notice as a UI contract. That omission is a presentation choice, not an access-control or secrecy boundary. The legacy `forwardToModel` field remains readable for transcript and plugin compatibility but no longer suppresses an entry. Do not embed this context inside a visible user turn or invent another transcript record type, because either leaks presentation details or breaks the parent chain and compaction.

## What changed vs upstream conventions

- No upstream PR/release/changelog workflows, no `scripts/committer` (use scoped `git add <paths>` per the root AGENTS.md), no CODEOWNERS gates, no mobile/macOS apps, no Control UI, no bundled skills tree, no docs i18n.
- Versioning: `package.json` is stamped by the Docker build (`scripts/write-build-info.ts`); no other version locations exist any more.
- CI: the repository root workflows build the runtime image from this directory. There is no separate runtime CI.
