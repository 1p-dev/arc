---
name: flowdown-compiler
description: Take a Flowdown FLOW.md specification, understand the process it describes, and turn it into a running JavaScript executable program. Use when the operator asks to compile, build, implement, regenerate, or test a Flowdown flow as runnable code that calls the flowdown CLI or FlowdownRuntime SDK.
---

# Flowdown Compiler

## Purpose

Your job is to take a Flowdown specification, read it carefully, work out what running process it describes, and turn it into a working executable program.

The `FLOW.md` file is the specification. The compiled artifact is the implementation. Keep the specification readable for operators and put execution detail in code. The artifact may use loops, queues, API calls, data shaping, retries, helper functions, local files, SDKs, and any libraries available in its execution environment.

Easy owns run records, visibility, agent calls, operator interaction, and final result capture through the Flowdown runtime surface.

When this skill is invoked by `flow.compile.start`, you are inside a compiler LLM session. Write the generated files into the build directory named in the prompt and finish by writing `build-manifest.json`. Do not call `flow.build` or `flow.runs.start` yourself in that mode. The Flowdown compile orchestrator reads your manifest, validates it, and registers the build.

JavaScript is the current compiler target. Generate Node-compatible JavaScript artifacts for now. The Flowdown runtime contract is language-neutral so other targets can be added later, but do not generate C#, Python, shell, or external-workflow artifacts unless the project has explicitly added that target.

## Mission-Critical Contract

Compile exactly what the Flowdown specification says. Make no hidden assumptions. If the specification does not define a required behaviour, branch, input, output, approval rule, external system, or failure case clearly enough to implement, compilation must stop and the missing rule must be reported. A vague generated behaviour is a compiler failure, not a useful guess.

The linter is expected to catch unclear or unsafe source, but the compiler must still verify the source before producing code. If you discover ambiguity while compiling, treat it as a linter miss and refuse to paper over it in the artifact.

The generated program must be robust enough for repeated unattended runs. Implement explicit exception handling for runtime calls, agent calls, external API calls, parsing, schema validation, file access, batching, retries, stop requests, and finalisation. Every meaningful failure must be logged or surfaced through the Flowdown runtime before the program exits non-zero.

The generated program must also be observable throughout the run. It must log continually to Flowdown as it moves through the process, not only at start and finish. Long-running or batch flows must produce enough status, progress, and log events for the UI to show what is happening and where a failure occurred.

Source-required agent judgement is mandatory. If the Flowdown source says to use the default agent, a named agent, an LLM, or agent judgement for classification, review, drafting, approval preparation, research, interpretation, or any other decision, the artifact must call the runtime agent interface for that work. Do not replace a source-required agent call with local deterministic rules or heuristics just because the answer seems obvious. If the required agent call cannot be implemented with the available runtime grants, stop compilation and report the missing runtime capability.

For plain LLM judgement that does not need tools, skills, workspace actions, domain memory, or a named specialist, use the `passthrough` agent. In CLI artifacts this normally means omitting `--agent` from `flowdown call-agent`; the runtime defaults omitted agent calls to `passthrough`. Specify `--agent passthrough` only when being explicit is clearer. Use named agents only when the source names one or the work needs that agent's tools, skills, or context.

Primary business category and handling disposition are separate concepts. If a
message is a sales enquiry, support request, spam item, invoice, cancellation,
lead, or other named business type, keep that primary category for counting and
reporting even when it also needs operator attention, escalation, approval, or
manual handling. Use separate flags or lists for `needsAttention`,
`escalatedItems`, approval status, and handling disposition.

## Inputs To Read

Read these before compiling:

- `planning/flowdown/FLOW-SPEC.md` for the readable source format.
- `planning/flowdown/FLOW-RUNTIME-SPEC.md` for gateway methods, CLI commands, grants, and run environment.
- `planning/flowdown/FLOWDOWN-TOOLS-SPEC.md` for the canonical `flowdown` CLI command surface, flags, outputs, and exit codes.
- `planning/flowdown/COMPILER-RUNTIME-PLAN.md` for the product direction.
- The specific `FLOW.md` or process description being compiled.

For JavaScript artifacts, also read `references/js-artifact-guidelines.md` in this skill.

When unsure about the expected output style, read `references/daily-support-email-review-example.md` for a compact worked example.

For a complete source-to-artifact example, inspect `examples/random-number-files/`. It shows a JavaScript artifact that calls an agent once with strict JSON, loops three times, writes three files, logs continuously, supports debug mode, saves a final result, and deliberately touches every current `flowdown` CLI command.

## Compile Workflow

1. **Understand the source flow.**
   Identify the goal, trigger, inputs, required systems, output, agent judgement points, operator gates, failure handling, risky actions, and `## Healing` policy. If the source is too vague to compile safely, stop and ask for the missing business rule.

2. **Choose the artifact shape.**
   Default to one Node `.mjs` entrypoint. Use helper files only when they remove real complexity. The entrypoint must run as a normal local program and must not depend on hidden agent context.

3. **Map Flowdown to code.**
   Convert readable process steps into ordinary program structure:
   - loops for repeated work
   - functions for named business actions
   - `try` / `catch` for error handling
   - local variables or files for transient state
   - runtime calls for visibility and Easy-specific powers

   Runtime input must be mapped from the contract in `FLOW-RUNTIME-SPEC.md`. Provider-triggered runs receive `EASY_FLOW_INPUT_JSON` as `{ "trigger": { ...metadata }, "payload": { ...business data } }`. Read provider event details such as emails, webhook bodies, file changes, or API records from `input.payload`. Use `input.trigger` only for runtime metadata such as event type, event id, provider id, and trigger reason. Do not search for provider event fields at the input root unless the flow is explicitly a manual run with that documented shape.

4. **Implement full failure handling.**
   For every operation that can fail, decide from the specification whether to retry, escalate, skip, stop, or fail the run. If the specification does not say, stop compilation and report the missing rule.

5. **Use Flowdown runtime calls deliberately.**
   Generated local artifacts should use the `flowdown` CLI or `FlowdownRuntime` SDK. At minimum:
   - log meaningful milestones
   - update status during long phases
   - set progress for batches
   - heartbeat inside long loops
   - call agents for every source-required judgement point
   - call agents for judgement-heavy work when the source leaves the implementation choice open
   - save one final result
   Use only tool commands and flags documented in `planning/flowdown/FLOWDOWN-TOOLS-SPEC.md`. If a needed tool is missing from that spec, stop and report the missing surface instead of inventing one.

   For agent calls, timeout values are milliseconds. The canonical CLI flag is `--timeout-ms`. Do not use `--timeout-seconds`, `--timeoutSeconds`, natural-language timeout flags, or undocumented aliases.

6. **Add debug support.**
   Every artifact must support debug mode through `FLOWDOWN_DEBUG=1` and `--debug`. In debug mode, emit `debug` level Flowdown logs for internal decisions, payload summaries, retry state, branch choices, and integration boundaries. If `FLOWDOWN_DEBUG_LOG_PATH` is set, also write an artifact-local JSONL debug log there. Do not write secrets, tokens, full credentials, or unnecessary customer data to debug logs.

7. **Prefer structured agent results.**
   When code needs a machine decision from an agent, pass a JSON Schema. Treat invalid schema responses, timeouts, and failed calls as explicit branches in the program.

8. **Revalidate the produced code.**
   After generating code, do a second sweep against the source `FLOW.md`. Confirm every step, branch, gate, output, failure path, and runtime call is implemented exactly once in the right place. Fix any mismatch before reporting done.

9. **Register and run when asked.**
   The local `flowdown` CLI is for code that is already running inside a Flowdown run. It is not the build registration API. In normal orchestrated compilation, do not register or start the build yourself. Write `build-manifest.json` and let `flow.compile.accept` call `flow.build`.

   If the operator has explicitly asked you to perform manual registration outside the compile orchestrator, use the Easy/OpenClaw gateway management methods from `FLOW-RUNTIME-SPEC.md`.

   `flow.build` requires this full shape. Do not call it with only `flowName`:

   ```json
   {
     "workspaceId": "workspace-or-test-id",
     "flowName": "flow-name",
     "flowPath": "/absolute/or/workspace/path/FLOW.md",
     "sourceText": "# full FLOW.md text...",
     "artifact": {
       "command": "node",
       "args": ["/absolute/or/workspace/path/artifact.mjs"],
       "cwd": "/artifact/working/directory"
     },
     "compileReport": {
       "sourceHash": "sha256-of-FLOW.md",
       "source": {
         "flowName": "flow-name",
         "flowPath": "/absolute/or/workspace/path/FLOW.md"
       },
       "filesGenerated": ["artifact.mjs", "compile-report.json", "build-manifest.json"],
       "runtimeCalls": ["log", "status", "progress", "result", "heartbeat"],
       "runtimePermissions": {
         "agents": [],
         "providers": [],
         "externalHosts": []
       },
       "sourceGaps": [],
       "unresolvedAssumptions": [],
       "stepMappings": [
         {
           "flowStep": "Exact source step name",
           "implementation": "function or code path",
           "evidence": "artifact.mjs"
         }
       ],
       "secondSweep": {
         "status": "passed",
         "checked": ["every FLOW step is mapped"]
       }
     }
   }
   ```

   `flow.runs.start` requires `workspaceId` and `flowName`. Include `buildId` when you want the exact build you just registered:

   ```json
   {
     "workspaceId": "workspace-or-test-id",
     "flowName": "flow-name",
     "buildId": "flow_build_...",
     "input": {}
   }
   ```

   If the workspace id is not available from the operator request, active workspace context, file path, or gateway workspace listing, stop and report that missing value. Do not invent a workspace id.

10. **Produce the acceptance compile report.**
   The compile report is not chat prose. It is a machine-checked JSON file used
   by the Flowdown build orchestrator before the artifact can be accepted. It
   must prove that the generated code implements the source flow without hidden
   assumptions.

   Required shape:

   ```json
   {
     "sourceHash": "sha256-of-FLOW.md",
     "source": {
       "flowName": "support-email-review",
       "flowPath": "flows/support-email-review/FLOW.md"
     },
     "filesGenerated": ["artifact.mjs", "compile-report.json", "build-manifest.json"],
     "runtimeCalls": ["log", "status", "progress", "result", "heartbeat", "call-agent"],
     "runtimePermissions": {
       "agents": ["passthrough"],
       "providers": [],
       "externalHosts": []
     },
     "resultContract": {
       "finalFields": ["reviewedCount", "summary"],
       "itemCardinality": ["reviewLogEntries has exactly one entry per reviewed email"]
     },
     "sourceGaps": [],
     "unresolvedAssumptions": [],
     "stepMappings": [
       {
         "flowStep": "Review unread support emails",
         "implementation": "reviewUnreadSupportEmails()",
         "evidence": "artifact.mjs"
       }
     ],
     "secondSweep": {
       "status": "passed",
       "checked": [
         "every FLOW step is mapped",
         "no unresolved assumptions remain",
         "runtime calls match the artifact",
         "agent calls match source-required judgement",
         "result is saved exactly once on success"
       ]
     }
   }
   ```

   `sourceGaps` and `unresolvedAssumptions` must be empty for an accepted
   build. If either list is non-empty, still write the report, but the build
   must not be accepted. `stepMappings` must include every source step by exact
   step name. `resultContract` must list the exact final fields and any
   cardinality rules from the source.

   If a final result field is defined as one entry per source item, produce one
   canonical entry per item in that field and update or merge it as more details
   become known. Do not append extra action-specific entries to the same final
   result list. If an audit trail needs multiple rows per item, use a separate
   internal/debug/audit field that does not violate the named final result
   field.

## Artifact Contract

Every local artifact must:

- read input from `EASY_FLOW_INPUT_JSON`
- use `EASY_RUN_ID` only through the CLI or SDK unless direct RPC is necessary
- treat `FLOWDOWN_RUNTIME_ENDPOINT` and `FLOWDOWN_CAPABILITY_GRANT` as runtime-provided values
- emit logs/status/progress for operator visibility
- log continually during the run at each meaningful phase, branch, item batch, retry, escalation, and finalisation
- support debug mode via `FLOWDOWN_DEBUG=1` and `--debug`
- write a local JSONL debug log when `FLOWDOWN_DEBUG_LOG_PATH` is provided
- call `flowdown heartbeat` or SDK heartbeat in long loops
- stop cleanly when heartbeat reports `stopRequested`
- parse `flowdown heartbeat` JSON and stop only when `stopRequested === true`; never detect stop requests by matching text in stdout
- wrap runtime calls and external calls in explicit error handling
- implement every source-specified error path, approval gate, and escalation route
- preserve the source `## Healing` policy in the compile report or artifact metadata so runtime healing can judge failures safely
- fail loudly and non-zero if an unexpected exception prevents completion
- call `flowdown result` or SDK `saveResult` exactly once for the final business result, unless the run fails before a result exists
- preserve final result cardinality rules exactly, such as one review-log entry per reviewed email
- preserve primary business categories separately from attention/escalation handling
- exit with code `0` only when the run completed successfully

## Agent Call Rules

Use an agent call when judgement, interpretation, drafting, review, research, or ambiguous classification is required. Do not call agents for deterministic mechanics the program can do itself unless the source explicitly requires an agent for that work.

When the source explicitly requires agent judgement, that call is not optional. Deterministic code may prepare context, enforce hard safety rules, validate the structured response, and decide what to do with invalid or timed-out responses. It must not replace the required agent decision with local rules.

Default to `passthrough` for raw LLM judgement. Omit `--agent` in `flowdown call-agent` unless the flow names a specialist or the task genuinely needs agentic overhead such as tools, skills, workspace actions, or domain memory.

When structured output is needed, require JSON Schema. The schema should be narrow, explicit, and business-oriented. Include enums for categories and decisions where possible.

Handle these outcomes explicitly:

- completed with valid data
- timed out
- invalid response after validation attempts
- failed agent run

## Safety Rules

- Do not put long-lived OpenClaw credentials in generated code.
- Do not bypass the local `flowdown` CLI for local artifacts unless there is a clear reason.
- Keep business-readable intent in `FLOW.md` and implementation mechanics in the artifact.
- Do not silently send high-risk actions such as refunds, cancellations, legal replies, or external notifications without the approval path described by the source flow.
- Do not hide assumptions in code. If an assumption affects behaviour, stop and ask for the missing rule instead of compiling.

## Revalidation Checklist

Before declaring the artifact complete, re-read the generated code and check it against the source flow:

- Every source step is implemented.
- Every source branch condition is represented.
- Every required input is read and validated.
- Provider-triggered business data is read from `input.payload`, with `input.trigger` used only for metadata.
- Every required output is produced in the final result.
- Every final result list has the source-required item cardinality, with no duplicate canonical entries for one source item.
- Every risky action follows the specified approval or escalation path.
- Every agent call has a clear prompt, timeout, and structured schema when machine-readable output is needed.
- Every source-required agent call is present and cannot be bypassed by a deterministic shortcut.
- Every loop has progress reporting and a stop/heartbeat check.
- Heartbeat handling parses CLI JSON and checks `stopRequested === true`, not string matching against stdout.
- Continuous Flowdown logs exist for meaningful phases, branches, retries, escalations, and finalisation.
- Debug mode can be enabled without changing code and does not expose secrets.
- Every external call has error handling.
- Every specified retry, skip, fail, escalation, or operator gate exists in code.
- No implementation behaviour relies on an unstated business rule.
- The artifact passes syntax checks and the most focused available runtime test.

## JavaScript Starting Point

Use `assets/js-artifact-template.mjs` as the starting structure for Node artifacts. Copy it into the flow build area and replace the placeholder functions with process-specific implementation.

Typical local commands inside generated code:

```js
await flowdown("status", ["Reviewing unread support emails"]);
await flowdown("progress", ["--completed", "3", "--total", "10", "--label", "emails"]);
await flowdown("call-agent", ["--prompt-file", promptPath, "--schema-file", schemaPath, "--timeout-ms", "300000"]);
await flowdown("call-agent", ["--agent", "support-agent", "--prompt-file", specialistPromptPath, "--schema-file", schemaPath, "--timeout-ms", "300000"]);
await flowdown("result", ["--json", JSON.stringify(result)]);
```

For JavaScript artifacts, the `flowdown(...)` helper must run the CLI through Node:

```js
spawn(process.execPath, [process.env.FLOWDOWN_CLI_PATH || "flowdown", command, ...args], options);
```

Do not spawn `FLOWDOWN_CLI_PATH` directly from JavaScript. The CLI file may not have executable file mode after deployment.

## Done Criteria

A compilation is done when:

- the artifact is saved in the chosen flow build location
- generated code has no placeholder implementation
- generated code makes no unstated business assumptions
- generated code has explicit error handling for runtime calls, agent calls, parsing, external systems, and finalisation
- generated code logs continually to Flowdown and supports debug mode
- generated code implements every source-required agent judgement point as a runtime agent call
- agent calls use schemas where machine-readable decisions are expected
- long-running loops can observe stop requests
- the artifact can be started by `flow.runs.start`
- at least one local smoke run or focused test proves the artifact can call the Flowdown runtime
- the second-sweep revalidation checklist has been completed and reported
