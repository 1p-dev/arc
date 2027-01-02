# Flowdown lint rules

This page lists every rule the Flowdown linter applies, for the feature described in [Flows](https://docs.1p.dev/parts/flows/).

Flows are early access. A flow is a `FLOW.md` file and the linter is the gate in front of a build: [Linter and compiler](../flowdown/compiler.md) describes the pipeline, and [Language reference](../flowdown/language.md) defines the sections, headings and keywords the rules below refer to. This page is the lookup table for the codes.

## The two passes

Pass 1 is deterministic. It parses the file, runs every rule marked `pass: 1` in the rule table, needs no network and returns at once. Every pass-1 rule has a checker in `runtime/src/flowdown/lib/pass1.ts`; a rule with no checker would pass by default, and none does.

Pass 2 is semantic. The rules a parser cannot decide are put to a model, and the system prompt is the body of the shipped `flowdown-lint` skill, read from disk at call time. One pass-1 error stops the lint before pass 2 runs: the runtime tool answers `pass2: { skipped: true, status: "blocked" }` with reason `structural_errors`.

Severity is a property of the rule, not of the finding.

| Pass | Errors | Warnings | Rules |
|---|---|---|---|
| 1, structural | 39 | 16 | 55 |
| 2, semantic | 3 | 12 | 15 |
| Both | 42 | 28 | 70 |

A pass-2 rule can also come back as `skip`, meaning it was not evaluated, either because the model returned no line for it, because the line named no location, or because the request failed. A skipped rule is not a pass and authorises nothing.

Inside a running installation the pass-2 verdict is stored against the hashes of the source and of its `REVIEW.md`, so a later edit reports `stale` rather than the old verdict. A stored `pass` is downgraded to `incomplete` when it carries no results at all, or carries any rule that came back as an error or a skip. Only a clean `pass` authorises a build.

## Running the linter

From the repository root:

```text
npx tsx runtime/assets/flowdown/lint.ts <path> [options]
```

`<path>` is a `FLOW.md` file, a flow directory, or a directory to walk. Only files named `FLOW.md` are linted; every other file is ignored.

| Flag | Effect |
|---|---|
| `--structural-only` | Skip pass 2 and report pass 1 only |
| `--json` | Emit results as JSON rather than text |
| `--quiet` | Print only errors and warnings, not passing rules |
| `--fix` | Print the suggested fix a finding carries, under its message |
| `--flows-dir <path>` | Directory that `RUN FLOW` references resolve against, defaulting to the parent of the flow's own directory |
| `--gateway-url <url>` | Where pass 2 posts its request, defaulting to `http://localhost:3000` |
| `--help`, `-h` | Print usage and exit `0` |

The command exits `0` when nothing failed with `error`, `1` when something did, and `2` when the path is missing or matched no `FLOW.md`. Command-line pass 2 posts one request to `/v1/chat/completions` at `temperature: 0`, taking its model and bearer token from the environment, and degrades every pass-2 rule to `skip` when that call fails.

Inside a running installation the same rules run through the `flowdown_lint` tool, which takes `path`, an optional `workspaceId` and an optional `flowsDir`, and runs a stricter pass 2 than the command line does. The assistant calls that tool, and Settings > Activity > Flows (`/manage/flows`) is where the result is checked.

## Reading the tables

The rules are listed by code, pass 1 first. The what-it-checks column is the rule's own description from the rule table, which is what the linter prints for a passing rule; a failing rule prints its checker's message instead, naming the step and the line.

This page is generated from `runtime/src/flowdown/lib/rules.ts` and `runtime/assets/skill-data/flowdown-lint/SKILL.md` at commit `efc7013c5` by `generate-lint-rules.py`. Change a rule or the skill and regenerate; do not edit the page.

## Pass 1, structural

The fix column is empty for most of pass 1: the shipped guidance file documents pass 2 only. Pass-1 findings carry their own suggested fix in the result, which `--fix` prints and `--json` includes as a `fix` field.

| Code | Severity | What it checks | How to fix |
|---|---|---|---|
| `C1` | warning | Declared requirements are used |  |
| `C2` | warning | RUN SKILL declared in Requires | Recorded contradiction: only `## Requires` is parsed into declarations, so C2 warns against a flow that states its needs under `## What This Process Needs`, the heading the pass-2 rules use. |
| `C3` | warning | ASK OPERATOR needs operator channel |  |
| `C6` | error | Requires entries have descriptions |  |
| `C7` | error | Compile-blocking business safety boundaries are explicit |  |
| `C9` | warning | Operator notification needs channel:operator declared (the async counterpart of C3) |  |
| `D1` | error | Description section present and non-empty |  |
| `E1` | error | Error coverage |  |
| `E2` | error | WAIT/TIMEOUT pairing |  |
| `E3` | error | RETRY max count |  |
| `E4` | error | RETRY exhaustion fallback |  |
| `EP1` | error | Entry Point bullets parse into a valid JSON Schema |  |
| `EP2` | error | Entry Point argument names are valid identifiers |  |
| `EP3` | warning | Trigger and Entry Point coexist safely |  |
| `H1` | error | Healing section |  |
| `H2` | error | Healing safe-to-fix guidance |  |
| `H3` | error | Healing operator warning guidance |  |
| `H4` | error | Healing notes |  |
| `K1` | warning | Large guidance bullets, extract to skill |  |
| `L1` | error | IF has actions |  |
| `L3` | error | GOTO targets exist |  |
| `L4` | warning | Possible unreachable visual step |  |
| `L8` | warning | Suspension keyword inside iteration prose |  |
| `L10` | error | ELSE unambiguous (no parallel IF blocks) |  |
| `L11` | error | RETURN/STOP used as terminators, not prose |  |
| `L12` | error | Branch body indented under IF / ELSE IF / ELSE |  |
| `M1` | error | Code fences balanced |  |
| `R1` | error | Flow references valid |  |
| `R2` | warning | Skill references valid |  |
| `R3` | warning | All inputs used |  |
| `R4` | error | No circular flow references |  |
| `R5` | warning | RUN HELPER targets exist |  |
| `R6` | warning | RUN JOB agent references valid |  |
| `R7` | error | Backticked prose references resolve |  |
| `S1` | error | Flow header |  |
| `S2` | error | Description |  |
| `S3` | error | Trigger or Entry Point section |  |
| `S4` | error | Steps section |  |
| `S5` | error | On Flow Error section |  |
| `S6` | error | Unique step names |  |
| `S7` | error | Step names |  |
| `S8` | warning | Filename matches |  |
| `S9` | error | Flow body is FLOW.md |  |
| `S10` | error | Flow name matches directory |  |
| `T1` | warning | Structured trigger block parses |  |
| `T5` | error | Event trigger: text and textRegex are mutually exclusive |  |
| `T6` | error | Event trigger: only source="channel" is supported |  |
| `T7` | error | Event trigger: filter is required (use {} to match all) |  |
| `T8` | error | Readable trigger prose names one unambiguous trigger mode |  |
| `Y1` | warning | Keywords UPPERCASE |  |
| `Y3` | warning | Step length advisory (over 30 lines) |  |
| `Y4` | error | No runtime implementation mechanics in source |  |
| `Y5` | error | No code fences or JSON literals in source | Recorded contradiction: the structured `## Trigger` block that T1, T5, T6 and T7 validate is a fenced JSON block, and Y5 rejects every fenced block in the file. |
| `Y6` | error | No technical placeholders or capability ids in source | Recorded contradiction: the shipped guidance writes a contact reference as `contact:<id>`, and Y6 reads the word id as a technical term, so that example form fails outside the two needs sections. |
| `Y7` | error | Structured references wrapped in backticks |  |

## Pass 2, semantic

Pass-2 rules are defined by the body of the `flowdown-lint` skill, which is both the linter's system prompt and the reference an authoring agent can load. The fix column condenses the opening of each rule's text there; that file carries the whole of it.

`Z1` is the exception. It is the linter's diagnostic for itself, emitted when the skill body is not on disk at any candidate path, and `FLOWDOWN_LINT_PROMPT_PATH` overrides where the loader looks.

| Code | Severity | What it checks | How to fix |
|---|---|---|---|
| `C4` | warning | Implicit capability needs | Implicit external capability needs. Scan each step for actions that require tools, skills, data, or external systems NOT declared in the plain-English ## What This Process Needs section or the legacy technical ## Requires section. For example, "check the CRM for an existing record" implies a CRM tool, and "send an email" implies an email channel. |
| `C5` | warning | Executable with declared capabilities | Executability. Evaluate each step with the needs declared in ## What This Process Needs, any legacy technical ## Requires declarations, and intrinsic model judgement. These sections list external dependencies; neither is an exhaustive list of the model's language and reasoning abilities. Fail only when the declared resources are being used outside their scope or the action remains impossible with the declared resources and intrinsic judgement together. |
| `C8` | warning | People are addressed through contacts (no ad-hoc {name, channel, address} triples or raw emails/phones) | People are first-class contacts. Anyone the flow addresses (ASK OPERATOR, named-person send, notify the team, draft to customer) MUST be referenced through the contacts directory. |
| `D2` | warning | Description matches the flow body (no hallucinated behaviour, plain English) | Description fidelity. The flow has a `## Description` section immediately after the `>` tagline, multi-paragraph plain-English explanation of what the flow does. Pass 1 (rule D1) already confirmed it's present and non-empty. Your job is to check that the prose actually MATCHES the rest of the FLOW.md, and is in the right voice for a non-technical reader. |
| `E5` | error | No silent failures | No step can silently fail. Every failure path must lead to an error handler, STOP, or ASK OPERATOR. Check each step, if something goes wrong and there's no ON ERROR, does the flow-level On Flow Error actually cover this case? |
| `K2` | warning | Instructional content in step body, extract to skill | Instructional content extractable to a skill. K1 (pass 1) catches obvious cases by bullet count and char volume. Your job is the semantic version: read each step body and judge whether part of it is *instructional content*, voice / tone / style guidance, decision rubrics, domain reference tables, brand rules, classification criteria, reply templates, escalation thresholds, anything that would read the same across many runs and isn't flow logic itself. |
| `L2` | warning | Decision completeness | Every decision block (IF/ELSE IF) should have an ELSE clause. If one is missing, is it actually a problem? Some IFs are followed by continuation that serves as the implicit else. Flag only genuine gaps where an unhandled condition could leave the flow in limbo. |
| `L5` | warning | Possible endless process | No infinite loops. For any GOTO that jumps backward, verify there is a real exit condition that will eventually be met. RETRY with a max count is fine. But "GOTO step 2" inside an IF that could always be true is a problem. |
| `L6` | warning | Branch outcome clarity | Every branch terminates. Follow each IF/ELSE IF/ELSE path through to its end. Does every one reach STOP, RETURN, GOTO to a valid step, or fall through to the next sequential step? |
| `L7` | warning | Final outcome clarity | Flow terminates. Considering all possible paths through the flow, does every path eventually reach STOP or RETURN? |
| `L9` | warning | Suspension keyword placement may need compiler care | Suspension keywords sit at step boundaries. The engine can only suspend a run between steps in the legacy step engine, but the current compiler/runtime model lets the generated artifact implement loops, current-item state, waits, and resumability in code. For source review, do NOT ask the author to add sentinel-loop, previousResults, queue-pop, or stepScratchpad language. |
| `L13` | error | Business rules are internally consistent | The business rules must be internally consistent across the whole FLOW.md. Compare the description, trigger or entry point, steps, branch structure, exceptions, healing policy and final error handling. Fail when one part requires behaviour that another part prevents or narrows. |
| `Q1` | warning | Ambiguous references | Ambiguous references. Scan each step for vague or under-specified references that would force an agent to ask questions before acting. |
| `Y2` | warning | Normal sentence case | Author-written natural language and author-defined headings use normal sentence case (not a rule about keywords, those are already checked). Never apply this rule to the fixed Flowdown headings. |
| `Z1` | error | Linter configuration |  |

## Related

- [Flowdown overview](../flowdown/README.md)
- [Language reference](../flowdown/language.md)
- [Linter and compiler](../flowdown/compiler.md)
- [Triggers and providers](../flowdown/triggers.md)
- [Flow tools and runtime methods](../flowdown/tools.md)
- [Tools and toolsets](tools.md)
- [Flows](https://docs.1p.dev/parts/flows/), the customer page this explains
