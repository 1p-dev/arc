---
created: 2026-04-09
updated: 2026-04-13
---


# Flowdown linter

Two-pass linter for Flowdown flows (`.flow.md` files). Code lives in `flowdown/`, entry at `flowdown/lint.ts`, modules in `flowdown/lib/` (`types.ts`, `rules.ts`, `parser.ts`, `graph.ts`, `pass1.ts`, `pass2.ts`, `format.ts`). TypeScript, ESM, ES2022.

See the [Flowdown project concept](../projects/flowdown.md) for language context.

## Two-pass architecture

### Pass 1 (structural, instant, no network)

20 rules checked by deterministic code. Covers:

- Markdown structure
- Error coverage: E1-E4
- Logic rules that are mechanical: L1, L3, L4
- Reference rules: R1-R4
- Style: Y1, Y3 (v1.4: excludes advisory blockquotes from line count)
- **Capability rules (v1.3):** C1, C2, C3

### Pass 2 (semantic, via LLM)

9 rules that need natural-language understanding. Calls the Player One gateway `/v1/chat/completions` endpoint with `temperature: 0` for deterministic results. Bearer auth via `OPENCLAW_TOKEN` env var, gateway URL via `OPENCLAW_URL`. Graceful fallback: returns all rules as `skip` if the gateway is unreachable.

Tested against the live gateway at `https://<dev-host>`. Correctly catches E5 (silent failures), L2 (missing ELSE), L5 (infinite loops), L6 (branch termination), L7 (flow termination), Y2 (sentence case), and the v1.3 rules C4/C5/Q1.

The runtime's own semantic lint (`runtime/src/agents/tools/flowdown/flowdown-lint.ts`) is a separate path: both review passes run as prepared agent tasks on the passthrough agent and declare the routing scope `flowdown-lint`, so operators can route them with a rule and a catalogue grade change cannot silently move them. See an internal note.

## CLI flags

```
--structural-only   Skip Pass 2
--json              JSON output (designed for UI consumption)
--quiet             Only show errors/warnings
--fix               Show suggested fixes inline
--flows-dir <path>  Where to resolve RUN FLOW references
--gateway-url <url> Override gateway URL
```

Env vars: `PLAYER_ONE_URL`, `PLAYER_ONE_TOKEN`, `PLAYER_ONE_MODEL`.

## Test fixtures

`flowdown/test/` contains 10 broken + 1 perfect flow. Each fixture exercises specific rules so regressions are caught by simple assertion of expected rule IDs in the output.

## Plugin integration

`plugin/src/tools/flowdown-lint.ts` exposes the linter two ways:

1. `api.registerTool()` -- `flowdown_lint` tool for LLM agents. Takes `{ path, structuralOnly?, flowsDir? }` with a workspace-relative path (agents don't know absolute paths).
2. `api.registerGatewayMethod("flowdown.lint", handler)` -- UI callable with absolute paths (UI knows its workspace layout).

Both share the same `parseFlow` -> `runPass1` pipeline. Registered in `plugin/index.ts` after the skills tools. Deployed in `v0.0.111`. Code is inert in production -- only invoked when explicitly called by name.

## Docker bundling

Plugin imports `../../../flowdown/lib/`, which esbuild resolves at build time. `Dockerfile` has `COPY --chown=node:node flowdown/lib /app/flowdown/lib` so the paths resolve during the Docker build. Flowdown lib is bundled into `dist/index.js`; source files are not needed at runtime.

## Non-obvious implementation notes

1. **Keyword detection order:** ELSE IF before ELSE before IF (prefix matching). ON TIMEOUT before ON ERROR (both start with "ON").
2. **STOP/RETURN on handler lines:** lines starting with `ON ERROR:` or `ON TIMEOUT:` may contain STOP/RETURN -- these are NOT captured as separate keywords (would confuse graph analysis).
3. **Error handler separation:** graph analysis finds the last top-level ON ERROR line and treats everything after as handler content (handles the WAIT + ON TIMEOUT pattern after an ON ERROR).
4. **R4 scope:** cycles must be filtered per-flow when reporting, not reported on every flow in the directory.
5. **List items need indent boosting (+2):** without this, nested branches at the same raw indent appear as top-level branches.
6. **R1 flags example flows by design:** examples reference flows that don't exist on disk (e.g. `handle-new-enquiry`). R1 is a real-reference check -- this is expected.
7. **R2 always passes:** no standard skill directory is defined in the spec. Needs a registry before it can meaningfully check.
8. **Y3 excludes advisory blockquotes (v1.4):** the step-line-count check skips `> Hint:`, `> Skills:`, and `> **Notes:**` because they're LLM-facing metadata, not operational behaviour. `ON ERROR` / `ON TIMEOUT` blocks still count -- those ARE part of the step's operational semantics. Skip continues until a non-blockquote line or a structural directive is seen. Added because the v1.4 Notes block would otherwise make annotated steps "look" complex and defeat the purpose of putting extended knowledge inline.

## Capability rules (v1.3, 2026-04-11)

Added alongside spec v1.3 constructs (`## Requires`, `## Assumptions`, `> Hint:`, `> Skills:`). All six new rules are **warnings**, not errors.

### Pass 1 -- structural (`flowdown/lib/pass1.ts`)

- **C1** -- every declared requirement must be used. Match strategy:
  - `skill:X` -- matched via `RUN SKILL: X`
  - `channel:operator` -- matched via `ASK OPERATOR`
  - `service:job-runner` -- matched via `RUN JOB`
  - Other kinds -- prose matching: whole name first, then significant kebab-tokens (>=4 chars)
- **C2** -- every `RUN SKILL: X` must have `skill:X` in `## Requires`.
- **C3** -- any flow using `ASK OPERATOR` must declare `channel:operator`.

### Pass 2 -- semantic (`flowdown/lib/pass2.ts`)

- **C4** -- LLM scans for implicit capability needs the author forgot to declare. "Check the CRM" without `tool:crm` is flagged.
- **C5** -- LLM checks each step is actually executable with the declared capabilities.
- **Q1** -- LLM surfaces ambiguous references not appearing in `## Inputs`, `## Requires`, or `## Assumptions`. **One warning per question**, unlike other rules which produce one per flow. The `## Assumptions` section exists so authors can clarify terms without having to rewrite the step prose -- Q1 respects anything listed there.

### What is NOT enforced (deliberate)

`> Skills:` (advisory context skills) has **no lint rules**. It is soft-fail by design. If a skill is genuinely required, use `**RUN SKILL:**` which is enforced. See [context skills soft-fail decision](../decisions/flowdown-context-skills-soft-fail.md).

### Test fixtures for v1.3

- `unused-requirement.flow.md` -- declares capabilities it never uses (C1)
- `undeclared-skill.flow.md` -- calls `RUN SKILL` without declaring it (C2)
- `missing-operator-channel.flow.md` -- uses `ASK OPERATOR` without declaring the channel (C3)

### Live test results (2026-04-11, client-onboarding.flow.md)

5 genuine Q1 questions found (starter template ambiguity, self-service guide location, "key contacts" scope, "communication channel" type, escalation target). One C4 (missing channel-status + email-audit). One C5 (declared capabilities insufficient to verify welcome message was sent). One Q1 false positive -- prompt may need tightening.

## Named steps (v1.2 impact)

When the language moved from numbered steps to named steps on 2026-04-10:

- `FlowStep.number` replaced with `name` + `index` (0-based document position)
- `LintResult.step` changed from `number` to `string` (step name)
- Graph nodes keyed by name instead of number
- `isTerminalLine` now matches `GOTO <anything>` (not `GOTO step N`)
- S6 checks name uniqueness; S7 flags legacy `Step N: Name` format
- L3 looks up targets by name
- All error messages reference step names

See [Named steps decision](../decisions/flowdown-named-steps.md).

## RETRY keyword: delayMs extraction (2026-04-12)

The parser now extracts `retryBudget` AND `retryDelayMs` from RETRY keywords alongside `maxCount`. Real flows write `RETRY up to 2 times with a 10-minute gap` -- the engine needs both the count and the delay to schedule suspended waits between attempts.

Recognised patterns:
- `with a <N> <unit> gap`
- `with a <N> <unit> delay`
- `<N> <unit> apart`

Units: seconds, minutes, hours. When no delay is specified, `retryDelayMs` is `null` (immediate retry). This change was driven by the engine design session -- `BUILD-PLAN-LINTER.md` updated accordingly.

## Directory and suspension rules (2026-04-13)

Flowdown v2 standardises on `flows/<name>/FLOW.md`. New rules from the engine
build:

- **L8** (Pass 1, error): suspension keyword inside iteration prose.
- **L9** (Pass 2, semantic, error): semantic catch for the same suspension
  inside iteration issue.
- **S9** (Pass 1, error): flow body must be named `FLOW.md`.
- **S10** (Pass 1, error): flow name matches directory.
- **R5** (Pass 1, warning): `RUN HELPER` target exists in the flow's `scripts/`
  directory. (Keyword renamed from `RUN SCRIPT` in v4.)
- **R6** (Pass 1, warning): `RUN JOB` agent reference resolves in the agent
  registry.
- **R7** (Pass 1, error): every backticked prose token resolves to a known
  skill, flow, or agent -- kind-prefixed forms (`skill:foo`, `flow:foo`,
  `agent:foo`) route to one catalog; bare kebab-case tokens are checked
  against all three.
- **Y7** (Pass 1, error): every structured-keyword target is wrapped in
  backticks. v4 mandatory; no migration window.

## History

- 2026-04-09: two-pass architecture built; initial rule set; test fixtures; R4 scope bug fixed; `--fix` + Pass 2 auth added; plugin wired up; Docker bundling fixed; deployed as `v0.0.111`
- 2026-04-10: named-step support added; spec v1.2
- 2026-04-11: capability rules added (C1/C2/C3 in Pass 1; C4/C5/Q1 in Pass 2); parser extended to read `## Requires`, `## Assumptions`, `> Hint:`, `> Skills:`; three new fixtures; `> Skills:` deliberately not enforced; runtime `flowdown_check_capabilities` tool lives separately from linter
- 2026-04-11: spec v1.4 -- `> **Notes:**` block added to parser + parseBlocks skip logic + types; **Y3 fixed to exclude advisory blockquotes** (`> Hint:`, `> Skills:`, `> **Notes:**`) from step line count so extended Notes don't make steps look complex (`ON ERROR` / `ON TIMEOUT` still count); linter redeployed to dev-host
- 2026-04-12: RETRY keyword parser extended to extract `retryDelayMs` alongside `retryBudget`; `BUILD-PLAN-LINTER.md` updated; driven by engine design requirements
- 2026-04-13: Directory-layout and suspension rules added for v2 Flowdown
  (`FLOW.md`, directory/name match, RUN SCRIPT existence, suspension in
  iteration). RUN SCRIPT was later renamed to RUN HELPER in v4 (2026-05-16).
- 2026-05-16: Added R6 (RUN JOB agent existence), R7 (backticked prose
  references resolve), Y7 (backtick convention for structured targets).
  Renamed RUN SCRIPT keyword to RUN HELPER. Implemented R2 (was a stub).
  Promoted helper-script scanning to a deterministic plugin tool
  (`flowdown_scan_scripts`).
