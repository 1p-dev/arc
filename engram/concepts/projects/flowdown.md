---
created: 2026-04-09
updated: 2026-09-14
---

# Flowdown

For the current compiled runtime, trigger behaviour and admission rules, start
with an internal note and [[flowdown-v2-trigger-runtime]]. This document
preserves the original language, linter and visualiser design; its dated spec
and build-plan sections are historical unless the current runtime docs confirm
otherwise.

A markdown-based natural-language programming language for AI agents. Named on
2026-04-09 during the session that built the initial linter. Early files used
`.flow.md`; current v2 layout is directory-based: `flows/<name>/FLOW.md` with
optional sidecar directories such as `scripts/`. Agents ARE the runtime -- they
read the flow and execute it step by step, following every keyword exactly. No
deviation, no improvisation.

The linter is the point. The 13 keywords exist so the linter can prove a flow is complete, terminates, handles errors, and references real things. LLMs could follow prose, but then we couldn't verify anything.

As of 2026-04-10 there is also a production graph visualiser in the UI (right-panel tool, not artifact) that live-refreshes on LLM edits and animates changes. See [visualiser decision](../decisions/flowdown-visualiser-right-panel.md).

See [Flowdown visualiser UX](flowdown-visualiser-ux.md) for later graph-layout
and readability patterns such as crossing reduction, hub reduction, simple IF
collapse, rough pencil rendering, and flow-info overlays.

As of 2026-04-12 the spec is **v1.6** (visualiser also received a second batch of fixes same day: C6 rule, decision-step dual edges, `collectBranchChildren` fix, card width 560px, upper-third positioning, Y3 threshold 30). v1.3 added capability declarations, ambiguity checks, step-level advisories, and a runtime capability check tool. v1.4 added the `> **Notes:**` step-level advisory block. v1.5--v1.6 added retry-with-delay syntax, Step Scratchpad, expanded Dispatch Contract, and locked the execution engine design. See [v1.3 features](#spec-v13-capabilities-assumptions-advisories-2026-04-11), [v1.4 features](#spec-v14-notes-block-2026-04-11), and [v1.6 engine design](#spec-v16-execution-engine-design-locked-2026-04-12) below.

**Engine design is now locked.** The source of truth is an internal plan. See [engine architecture decision](../decisions/flowdown-engine-architecture-v1.md) and [engine tool concept](../tools/flowdown-engine.md).

## 13 primitives

IF, ELSE, ELSE IF, GOTO, RETRY, STOP, RETURN, WAIT, RUN FLOW:, RUN SKILL:, RUN JOB:, ASK OPERATOR:, ON ERROR:, ON TIMEOUT:

## Where things live

- **Linter code:** `flowdown/` (TypeScript, ESM, ES2022)
  - Entry: `flowdown/lint.ts`
  - Modules in `flowdown/lib/`: `types.ts`, `rules.ts`, `parser.ts`, `graph.ts`, `pass1.ts`, `pass2.ts`, `format.ts`, `parseBlocks.ts` (block parser + `buildFlowView`), `diffFlow.ts` (AST diff for change animation)
- **UI visualiser:** `ui/src/components/flowdown/` (FlowCanvas, FlowCard, FlowDetailPanel, FlowBreadcrumbs, useFlowLayout, useFlowdownFile, useFlowChangeAnimation, panelCommandBus). Mounted via `ui/src/components/right-panel/FlowdownPane.tsx` as a `"flowdown"` tool in `RightPanel`. Uses `@flowdown/*` Vite alias with narrow tsconfig include list to import lib files.
- **Test fixtures:** `flowdown/test/` -- 10 broken + 1 perfect flow, each exercises specific rules
- **Plugin integration:** `plugin/src/tools/flowdown-lint.ts` (agent tool + gateway method)
- **Docker:** `Dockerfile` copies `flowdown/lib/` into the build context so esbuild bundles imports into `dist/index.js`
- **Spec:** an internal plan (currently v1.6)
- **Build plan:** an internal plan
- **Examples:** an internal plan -- 4 flows, all in markdown-native syntax

## Markdown as syntax (spec v1.1+)

Flowdown files must use proper markdown formatting as syntax:

- Keywords in **bold**: `**IF**`, `**STOP**`, `**RUN FLOW:**`
- Error handlers in blockquotes: `> **ON ERROR:** ...`
- Branch content as list items: `- do the thing`
- Identifiers in backticks: `` `handle-new-enquiry` ``
- List items get +2 indent boost in graph analysis to preserve nesting

Y1 enforces all of this: bold, uppercase, blockquote for top-level handlers.

## Named steps (spec v1.2, 2026-04-10)

Steps are identified by unique name, not sequential number. Header format `### Step Name` (not `### Step N: Name`). GOTO references the name: `**GOTO** Verify setup completeness`. Execution order follows document order unless GOTO redirects. See [Named steps decision](../decisions/flowdown-named-steps.md).

## Spec v1.3: capabilities, assumptions, advisories (2026-04-11)

Four new author-facing constructs, six new linter rules (C1-C5 + Q1), and a runtime capability check.

**Flow-level sections:**

- `## Requires` -- declares external capabilities. Kinds: `skill`, `tool`, `channel`, `service`, `api` (plus free-form). Parsed into `ParsedFlow.requires: FlowRequirement[] { id, kind, name, description, line }`.
  ```markdown
  ## Requires
  - `skill:send-email` - SMTP email sending
  - `tool:crm` - read/write client records
  - `channel:operator` - human escalation
  ```
- `## Assumptions` -- author-declared meanings for ambiguous terms. Parsed into `ParsedFlow.assumptions: FlowAssumption[] { term, meaning, line }`. Used by Q1 to suppress warnings about terms already clarified.

**Step-level advisory blockquotes:**

- `> Hint: ...` -- free-text LLM guidance. Parsed into `FlowStep.hint`.
- `> Skills: \`a\`, \`b\`` -- advisory context skills, comma-separated, backticks stripped. Parsed into `FlowStep.contextSkills: string[]`. **Deliberately NOT enforced** -- soft-fail by design. See [context skills soft-fail decision](../decisions/flowdown-context-skills-soft-fail.md).

**Three-tier action taxonomy:**

| Construct | Purpose | Strict? |
|-----------|---------|---------|
| `> Hint:` | Free-text tribal knowledge (1-2 sentences) | No |
| `> **Notes:**` | Paragraph-length step-specific detail (v1.4) | No |
| `> Skills:` | Knowledge to load into context | No (soft-fail) |
| `**RUN SKILL:**` | Invoke a skill as an action | Yes (linter + runtime) |

**New linter rules:** C1-C5 + Q1. See [linter concept](../tools/flowdown-linter.md) for details.

**C6 (added 2026-04-12, error):** every `## Requires` entry must have a non-empty description. Root cause of C2/C3 false positives: entries without descriptions were silently dropped from `flow.requires`, so C2 could not match them. Parser now accepts entries with or without descriptions (both land in `flow.requires`); C6 then hard-fails the missing-description case with a clear fix-format message. Descriptions are mandatory because they feed the capability checker, the runtime report, and the UI requirements panel.

**New runtime tool:** `flowdown_check_capabilities` -- separate from the linter, checks whether a flow can actually execute given a set of available capability IDs. Advisory context skills are NOT included in the check. See [check-capabilities concept](../tools/flowdown-check-capabilities.md).

## Spec v1.4: Notes block (2026-04-11)

New step-level advisory blockquote for paragraph-length per-step detail that is too narrow to be a reusable skill. The user was worried that per-step LLM knowledge could bloat the compact card visualisation; resolution was to keep it inline with the flow (so it travels with the process logic) but render it **only in the side panel, not on compact cards**.

**Heuristic:** if you'd use it in one flow, put it in Notes. If in three or more, make it a skill.

**Syntax:**

```markdown
### Verify CRM record
> Hint: use the REST endpoint `/api/clients?email=...` -- rate-limits on GraphQL.
>
> **Notes:**
> The CRM has a dual-write issue when multiple clients share the same email
> domain. Before writing a new record, check if there's an existing record
> with the same primary contact. If there is, link them with
> `/api/clients/link` instead of creating a duplicate.
>
> When the CRM returns a 409, delete the orphan first with
> `DELETE /api/clients/:id?force=true`. Do NOT use force=true outside this
> recovery path -- it bypasses audit logging.

Check the CRM for an existing `client` record.
```

**Parsing rules:**
- Starts with `> **Notes:**` (bold marker REQUIRED to distinguish from ordinary blockquoted prose)
- Continues across subsequent `>` lines (stripping the `> ` prefix)
- Blank `>` lines become paragraph breaks inside the notes
- Ends at first non-blockquote line OR at another directive (`> **ON ERROR:**`, `> **ON TIMEOUT:**`, `> Hint:`, `> Skills:`)

**Implementation:**
- `flowdown/lib/parser.ts` -- step-scan loop extended with `inNotes` state machine. Captured body normalised (3+ newlines -> 2) and stored on `FlowStep.notes`.
- `flowdown/lib/parseBlocks.ts` -- advisory blockquote skip logic extended to also skip `Notes:` directives so the block isn't rendered as a generic blockquote in the card body (it's metadata the main parser already extracted to `step.notes`).
- `flowdown/lib/types.ts` -- `FlowStep` gains `notes?: string | null` and `notesLine?: number | null`. Same fields added to `StepView` in `parseBlocks.ts`.

**Y3 rule fix:** adding Notes initially triggered Y3 (step over 15 lines), the exact failure mode the user was worried about. Fix: Y3 now excludes advisory blockquotes (`> Hint:`, `> Skills:`, `> **Notes:**`) from its line count, but still counts `ON ERROR` / `ON TIMEOUT` blocks because those ARE operational behaviour. See [linter concept](../tools/flowdown-linter.md) for details. **Y3 threshold raised to 30 lines (2026-04-12):** multi-inbox flows legitimately reach 17+ lines; bumped from 15. Updated in FLOW-SPEC, skill, and linter.

**UI visualiser:** not yet implementing Notes. Code is unaware of `step.notes` -- needs a card indicator and side-panel full rendering. Tracked in an internal plan + 7 (doc renamed to "v1.3--v1.4").

## Plugin exposure

- `flowdown_lint` tool (agents): workspace-relative path
- `flowdown.lint` gateway method (UI): absolute path
- `panel_command` tool (agents): UI steering for the visualiser -- 10 commands (focus_step, zoom_*, open, push/pop subflow, close). See [panel_command](../tools/panel-command.md).
- Registered in `plugin/index.ts` after the skills tools
- Deployed in `v0.0.111` (linter); visualiser plugin half deployed 2026-04-10; v1.3 + v1.4 parser redeployed to dev-host 2026-04-11
- Code is inert in production -- only invoked when called by name

## Spec v1.6: execution engine design locked (2026-04-12)

Two-day design push locked the v1 execution engine. Architecture: **engine owns control flow, LLM owns step prose**. Full details in [engine architecture decision](../decisions/flowdown-engine-architecture-v1.md).

Key additions in v1.5--v1.6:
- **Retry-with-delay syntax:** RETRY clause now accepts `with a <N> <unit> gap/delay` or `<N> <unit> apart`. Parser extracts `retryBudget` AND `retryDelayMs`. Engine schedules a suspended wait between attempts using the WAIT wake machinery.
- **Step Scratchpad:** `FlowStepState.scratchpad` field; LLM sets it via `flow_state({action: "wait"|"fail", scratchpad: {...}})`; context includes `stepScratchpad` on next dispatch of the same step.
- **Expanded Dispatch Contract:** runId, dispatchId, inputs, previousResults, retryCount, operatorResponse, branchMap, stepScratchpad all in the dispatch context.

Build order: Day 1 (engine core) -> Day 2 (integration + gateway) -> Day 3 (UI). Build not yet started.

## Visualiser fixes (2026-04-12)

Second batch of visualiser fixes, same day as engine lock.

**C6 rule (parser + linter):** Requires entries without descriptions were silently dropped; C6 hard-fails them. Parser now accepts both forms. Descriptions are mandatory.

**Decision-step dual edges:** conditional GOTOs inside IF branches must coexist with the sequential fallthrough edge. Decision-type steps now emit BOTH forward GOTO edges AND the sequential fallthrough. Non-decision steps with unconditional forward GOTOs still replace the sequential edge. Applied in both `forwardTargetsOf` and the connector pass.

**`collectBranchChildren` fix:** the catch-all that absorbed any non-list line as a branch child is replaced with `break`. Empty lines also now break the collector. Branch children MUST start with `- `.

**Card width 560px:** doubled from 280px. Changed in `useFlowLayout.ts` (CARD_WIDTH + GAP_X), `flowdown.css` (.fc + .fd-questions), `FlowFxLayer.tsx` (CARD_WIDTH constant for particle paths).

**Upper-third positioning (`panToStep`):** changed from dead-centre to `targetY = visibleTop + visibleHeight/3`. Card TOP edge placed there, not card centre.

**Y3 threshold 30:** raised from 15 (legitimate multi-inbox steps reach 17+ lines). Updated in FLOW-SPEC, skill, and linter.

## Visualiser: key implementation notes (2026-04-11 polish session)

**Card centring (`panToStep`):** uses hardcoded `DETAIL_PANEL_WIDTH = 360` and `TOOLBAR_TOP_INSET = 48` constants. The detail panel is a SIBLING of the canvas wrap, not a descendant -- `wrap.querySelector(".fd-detail")` always returns null. Do not attempt DOM queries. Constants are intentional and correct.

**Single-click behaviour:** select + centre + zoom to `FOCUS_ZOOM` (1.2). Fit All is a toolbar button, not double-click. No `requestAnimationFrame` or `setTimeout` on primary actions.

**Card hover:** `border-color` tint + 1px `outline` (zero layout impact). Not `translateY` or shadow inflation.

**Sub-flow resolution:** `FlowdownPane.handleRunFlow` calls `gateway.request("flowdown.resolveFlow", { workspaceId, name })`. Never string-appends paths. See [flowdown flow directory decision](../decisions/flowdown-flow-directory.md).

**Detail panel inline editor:** textarea pre-filled with `step.body`; save splices edited lines back into `rawContent` and uploads. ✏️ edits full body; 📝 pre-inserts `> **Notes:** ` then opens editor. No AST patching. See [inline editor decision](../decisions/flowdown-inline-editor.md). Uncommitted as of 2026-04-11 (operator was still testing).

## Current inbound Flow behaviour (2026-09-14)

Inbound triggers separate **ownership** from **routing**. A trigger's
`handling` is `observe` by default; `handle` claims the message for a Flow.
Account `inbound.unclaimed` remains the fallback for messages no Flow claims.
Claiming must still notify the shared observer once: the inbound claim result
uses `notifyObservers`, and `fireInboundObservers` emits `message_received`
exactly once so Flow waits, human-ask resumption, idle refresh, and operator
bridges remain visible. Operator handlers at priority 100 continue to beat
Flows at priority 70.

`inbound.routing` is independently `conversation` (default) or
`deterministic`. Every inbound message is normalised; only conversation routing
calls the agent router. Deterministic routing uses the compiled target and must
fail toward conversation routing for an unknown value. Canonicalise this
decision in `runtime/src/flowdown/store/inbound-routing.ts`, rather than
letting channel adapters infer it.

Compiled Flow paths use real identity, not merely a normalised spelling:
resolve the candidate and trusted root through an existing ancestor, realpath
both, then apply lexical containment. The source workspace may intentionally
contain aliases; strict symlink-free checks belong only to artifact subtrees.
Persist canonical paths, keep old stored paths readable, and make comparisons
tolerant until they are rewritten. See
an internal note.

## Historical April 2026 planning status

1. **Flow execution runtime:** architecture locked in v1.6, build starts Day 1. See [engine concept](../tools/flowdown-engine.md).
2. **Dry-run mode:** spec defines (logs would-run instead of executing), deferred -- not on critical path for correct live execution.
3. **R2 skill validation:** needs a skill registry.
4. **Flow listing/creation UI:** `flowdown.resolveFlow` is live; flow listing and creating new flows from the UI not yet built.
5. **Real operational flows:** the 4 examples are demos; no production flows exist.
6. **`flowdown.invalidateFlowIndex` called from UI file-write path:** shipped (gateway method live) but not yet wired to the UI's file-write path; 60s TTL is acceptable for now.

## Related

- [Flowdown engine architecture v1](../decisions/flowdown-engine-architecture-v1.md) -- locked engine design: engine owns control flow, LLM owns step prose
- [Flowdown engine tool concept](../tools/flowdown-engine.md) -- planned engine: FlowRun/FlowEvent shapes, SQLite tables, gateway methods, codebase locations
- [Flowdown linter architecture](../tools/flowdown-linter.md) -- two-pass structural + semantic linter
- [flowdown_check_capabilities runtime tool](../tools/flowdown-check-capabilities.md) -- runtime readiness check (v1.3)
- [Markdown as Flowdown syntax](../decisions/flowdown-markdown-syntax.md) -- why v1.1 made markdown formatting load-bearing
- [Named steps](../decisions/flowdown-named-steps.md) -- step identity by name in v1.2
- [Context skills soft-fail](../decisions/flowdown-context-skills-soft-fail.md) -- why `> Skills:` is advisory, not strict (v1.3)
- [Visualiser right-panel decision](../decisions/flowdown-visualiser-right-panel.md) -- production UI, not artifact
- [Live refresh](../decisions/flowdown-live-refresh.md) -- orchestration events, 250ms debounce
- [Silent LLM context](../decisions/flowdown-silent-llm-context.md) -- extraSystemPrompt rides user turns
- [@flowdown Vite alias](../decisions/flowdown-vite-alias.md) -- narrow include trick
- [panel_command](../tools/panel-command.md) -- LLM UI-steering tool + event bus

## History

- 2026-04-09: language named, initial linter built with two-pass architecture, markdown-native syntax introduced (spec v1.1), plugin integration, deployed as v0.0.111
- 2026-04-10: named steps introduced (spec v1.2), linter updated accordingly
- 2026-04-10: production graph visualiser built as right-panel tool; live refresh via orchestration events; silent LLM context via extraSystemPrompt; panel_command tool for LLM UI steering; parseBlocks.ts + diffFlow.ts added to shared lib
- 2026-04-11: spec v1.3 -- `## Requires`, `## Assumptions`, `> Hint:`, `> Skills:` (soft-fail); linter rules C1-C5 + Q1; runtime `flowdown_check_capabilities` tool; test fixtures for C1/C2/C3; all four example flows gained capability declarations
- 2026-04-11: spec v1.4 -- `> **Notes:**` step-level advisory block for paragraph-length step-specific detail; parser state machine + parseBlocks skip + types updated; Y3 fixed to exclude advisory blockquotes from line count; plugin redeployed to dev-host; UI rendering pending
- 2026-04-11: UI polish -- RETRY delay chip; panToStep centring fix (constants not DOM query); card hover zero-layout-impact; flows/ vs flowdown/ mismatch fixed (skill rewrite + flowdown.resolveFlow gateway method); detail panel inline editor (textarea splice-and-upload)
- 2026-04-12: spec v1.6 -- execution engine design locked; retry-with-delay syntax added (parser extracts `retryBudget` + `retryDelayMs`); stepScratchpad added; Dispatch Contract expanded; `flow_step_attempts` dropped; build plan at an internal plan
- 2026-04-12: visualiser fixes -- C6 rule (Requires descriptions mandatory); decision-step dual edges (conditional GOTO + sequential fallthrough); `collectBranchChildren` catch-all replaced with `break`; card width 560px; upper-third `panToStep` positioning; Y3 threshold raised to 30; "Steps say what, not how" design principle added to FLOW-SPEC; "Step cost" section added to Flowdown skill; Docker UI build fix (`COPY flowdown/lib` in `Dockerfile.ui`, commit `8ddf265`)
- 2026-04-13: v2 directory layout standardised on `flows/<name>/FLOW.md`;
  dispatch trim model added to the engine; visualiser readability work captured
  in the Flowdown visualiser UX concept.
