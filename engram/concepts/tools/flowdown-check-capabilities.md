---
created: 2026-04-11
updated: 2026-04-11
---

# flowdown_check_capabilities

**Runtime** capability check for Flowdown flows. Separate from the linter -- the linter checks structural consistency at author time (`**RUN SKILL: X**` must be in `## Requires`); this tool checks that the flow can actually execute **now** given a set of currently available capability IDs.

Introduced 2026-04-11 alongside Flowdown spec v1.3.

## What it answers

Given a parsed flow and a list of available capability IDs (e.g. `["skill:send-email", "tool:crm", "channel:operator"]`), is the flow **ready to run**?

## Library

`flowdown/lib/capabilities.ts`: `checkCapabilities(flow, availableIds: string[])` returns:

```ts
interface CapabilityReport {
  file: string;
  flow: string;
  declared: CapabilityCheckResult[];   // from ## Requires
  implicit: CapabilityCheckResult[];   // from keywords (RUN SKILL, ASK OPERATOR, RUN JOB)
  missing: number;
  ready: boolean;
}
```

**Two match modes** on each entry:
1. **Exact `kind:name`** -- `skill:send-email` matches `skill:send-email` only.
2. **Bare name** -- `send-email` matches any kind with that name (`skill:send-email`, `tool:send-email`, etc.).

This handles callers who hand-roll lists without kinds as well as strict type-aware callers.

**`declared`** -- walks `flow.requires` from `## Requires`. If a requirement isn't in `availableIds`, it's marked missing.

**`implicit`** -- walks flow keywords and synthesises capability IDs:
- `RUN SKILL: X` -> `skill:X`
- `ASK OPERATOR` -> `channel:operator`
- `RUN JOB: X` -> `service:job-runner`

`missing` is the total count across both lists; `ready` is `missing === 0`.

## What it does NOT check

**`step.contextSkills` (from `> Skills:` advisory blockquotes) are deliberately excluded.** They are soft-fail hints, not runtime requirements. See [context skills soft-fail decision](../decisions/flowdown-context-skills-soft-fail.md). A flow can be `ready: true` with missing advisory skills -- the agent executor is expected to load what it can and continue.

## CLI

`flowdown/check-capabilities.ts`:

```bash
npx tsx flowdown/check-capabilities.ts <flow.flow.md> \
  --available "skill:send-email,tool:crm,channel:operator" \
  [--json]
```

Comma-separated available IDs. `--json` dumps the full `CapabilityReport`; default is a human summary.

## Plugin integration

- **Agent tool:** `flowdown_check_capabilities` (`plugin/src/tools/flowdown-check-capabilities.ts`)
- **Gateway method:** `flowdown.checkCapabilities` (called by UI)
- Registered in `plugin/index.ts`
- Shares `parseFlow` pipeline with the linter; no duplicate parsing

## Why this exists separately from the linter

The linter answers "is this flow well-formed and consistent?" -- it's an **author-time** check and runs against the static flow file. Capability availability is a **runtime** concern: the same well-linted flow might be ready on one agent and not on another, depending on which skills are registered, which tools are mounted, and which channels are wired up.

Keeping them separate means:
- Linter stays fast and deterministic (no need to know about a runtime agent context).
- Capability check can be called just before executing a flow to short-circuit with a clean error.
- UI can show a "ready / not ready" badge without running a full lint.

## Open follow-up: skill registry discovery

Currently, callers must pass `availableIds` manually. A gateway method that enumerates the current agent's registered tools/skills/channels would remove that burden -- the UI and the runtime would just ask "what's available right now?" rather than having to thread the list through. Noted as open work on 2026-04-11.

## Related

- [Flowdown project](../projects/flowdown.md) -- spec v1.3 overview
- [Flowdown linter](flowdown-linter.md) -- author-time structural + semantic checks
- [Context skills soft-fail](../decisions/flowdown-context-skills-soft-fail.md) -- why advisory skills are excluded from the readiness check
