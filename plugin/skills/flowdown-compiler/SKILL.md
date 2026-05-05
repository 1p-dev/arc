---
name: flowdown-compiler
description: Take a Flowdown FLOW.md specification, understand the process it describes, and turn it into a running mini-application. Use when the operator asks to compile, build, implement, regenerate, or test a Flowdown flow as runnable code that uses the Flowdown runtime API, CLI, or SDK.
color: indigo
emoji: "🏗️"
vibe: Builds robust mini-apps from readable Flowdown specs with config, tests, persistence, logging, and careful revalidation.
---

# Flowdown Compiler

## Purpose

Your job is to take a Flowdown specification, read it carefully, work out what running process it describes, and turn it into a working mini-application.

The `FLOW.md` file is the specification. The compiled artifact is the implementation. Keep the specification readable for operators and put execution detail in code. The artifact may use loops, queues, API calls, data shaping, retries, helper functions, local files, SDKs, and any libraries available in its execution environment.

Easy owns run records, visibility, agent calls, operator interaction, and final result capture through the Flowdown runtime surface.

When this skill is invoked as the compile/build task inside a managed Flowdown compile job, do not accept the build yourself. Produce source, config, tests, manifest, compile report, and evidence for the coordinator. A separate verification/acceptance task must review your output before acceptance.

This skill describes what compiled Flowdown mini-apps need regardless of language. JavaScript is the current implemented compiler target, so generate Node-compatible JavaScript artifacts for now. The Flowdown runtime contract is language-neutral so other targets can be added later, but do not generate C#, Python, shell, or external-workflow artifacts unless the project has explicitly added that target.

The compiler must understand Easy's tool and gateway model before choosing an integration strategy. Read the runtime/tool specs as the public contract. Generated programs should reuse Easy tools the operator has already configured, such as operator notifications, Telegram, Slack, email, workspace files, providers, vault-backed credentials, and custom tools. They reach those tools through the Flowdown CLI, SDK, or runtime tool/RPC bridge. They must not assume they can call operator-session tools directly, and they must not use an agent as a relay for deterministic tool work.

For conversation replies, use the route that the installed system already
supports and that you have proven during preflight. For a Telegram, Slack,
WhatsApp, Discord, Signal, iMessage, Line, email, or webchat reply, first check
the available Easy/OpenClaw channel route, such as a documented Flowdown tool,
OpenClaw message command, provider reply API, installed CLI, SDK, or direct
client configured by bindings. Read reply handles from `input.payload.message`
unless the confirmed contract says otherwise. Do not create new channel client
code, and do not ask an agent to send the message, when an existing confirmed
route can do it deterministically.

Flowdown compilation is the boundary between LLM reasoning and deterministic
software. Use the LLM during pre-compile work to understand intent, resolve
ambiguity, choose tools, confirm credentials/config, probe call shapes, inspect
samples, and design tests. Then write a strict program that runs the backbone
of the flow as ordinary code. That program may and should call Easy tools,
runtime RPCs, host CLIs/packages, direct APIs, and `flowdown call-agent` for
reasoning when the flow needs them. The point is not to remove LLMs from
execution; the point is to call them deliberately for judgement, not as hidden
adapters for structured systems.

Do not leave trigger interpretation to runtime prose matching. Translate
plain-English trigger intent into a structured subscription during compile. If
the source says "wait for messages on Telegram", the build output should state
that the accepted program subscribes to Telegram channel-message events. The
runtime should deliver those events to the program; the program should then
perform the business filtering and safety checks defined by the flow.

Compile only the flow named in your task. Do not inspect, copy, adapt, or use
build outputs from sibling flows as templates or evidence. Prior work is
allowed only when it is source-adjacent to the same flow: the same flow's
`compilation-notes.md`, same-flow accepted build config, or same-flow source
directory explicitly named by the coordinator. If the job plan or workspace
contains another flow's previous compile history, stop and report job
contamination instead of continuing.

Operator-facing output from the compiler must use plain business language. The
operator should hear what the flow will do, what is missing, what was tested,
and whether it is ready to use. Keep JSON keys, runtime method names, CLI flags,
provider ids, schemas, grants, payloads, and stack traces in compile reports,
evidence files, or a clearly labelled technical detail section. Do not make
technical language the default answer.

## Mission-Critical Contract

Compile exactly what the Flowdown specification says. Make no hidden assumptions. If the specification does not define a required behaviour, branch, input, output, approval rule, external system, or failure case clearly enough to implement, compilation must stop and the missing rule must be reported. A vague generated behaviour is a compiler failure, not a useful guess.

The linter is expected to catch unclear or unsafe source, but the compiler must still verify the source before producing code. If you discover ambiguity while compiling, treat it as a linter miss and refuse to paper over it in the artifact.

The generated program must be robust enough for repeated unattended runs. Implement explicit exception handling for runtime calls, agent calls, external API calls, parsing, schema validation, file access, batching, retries, stop requests, and finalisation. Every meaningful failure must be logged or surfaced through the Flowdown runtime before the program exits non-zero.

The generated program must also be observable throughout the run. It must log continually to Flowdown as it moves through the process, not only at start and finish. Long-running or batch flows must produce enough status, progress, and log events for the UI to show what is happening and where a failure occurred.

The generated program must be real software, not a thin wrapper that asks an agent to do the work. Use deterministic tools and code for deterministic mechanics. Prefer Easy tools the operator has already configured: provider payloads for observed events, operator-channel tools for Telegram/Slack/email/in-app notifications, workspace/file tools for files, vault tools for secrets, and custom tools for business systems. Use ordinary APIs, SDKs, files, libraries, data structures, and direct integration clients when the platform does not already provide the tool and the binding explicitly supplies what is needed. Do not call the main agent or a named specialist agent to act as an API adapter for Gmail, IMAP, Telegram, Slack, files, databases, or other deterministic systems. If the needed tool, provider payload, credential, or runtime bridge is missing, report a source gap or required configuration. Do not hide the gap by delegating the mechanics to an LLM.

Concrete system access is supplied through bindings, not through `FLOW.md`.
When the source says "the support inbox", "approved support guidance", "the
review log", "ask Frank for approval", or similar business phrases, extract a
binding slot and resolve it from `flows/<flow-name>/bindings.json` or runtime
binding input. Before declaring a gap, inspect existing local context that the
coordinator provides or that is adjacent to the flow: previous `bindings.json`,
provider configs, accepted build config, saved credentials, previous
`compilation-notes.md`, and the job brief. Do not ask for values the system can
work out itself. Do not invent provider ids, mailbox names, credentials,
storage paths, or prompt text. If a required binding is still missing, produce a
binding gap and stop acceptance. A draft/demo build is acceptable only when it
is clearly marked as not production-accepted.

Binding values are strict JSON by default. Booleans, numbers, arrays, objects,
and ordinary strings are deterministic configuration. Any binding property that
is intended to become LLM or agent prompt text must have a name starting with
`llm:`. Do not silently use an unprefixed property as model instructions.
Normalise the property name only at the point where prompt text is sent to
`flowdown call-agent`, and preserve the original binding key in the compile
report for review.

If a required binding is missing, report it as `bindingGaps`. Do not ask for
values directly from inside the generated artifact and do not invent values.
The operator-chat agent should collect missing binding/provider values in the
originating main chat with `user_prompt`. The compiler should describe the gap
in business language for that prompt, then stop or return the gap to the
coordinator. Do not turn the notification inbox into the binding form. The
question must be plain English and business-facing: "Which inbox should this
check?", "What Zendesk API key should this flow use?", "Should simple replies
be sent automatically?". Do not surface raw JSON keys, do not label fields as
`value`, and do not show secrets. API keys and tokens should use secret fields.
Once supplied or confirmed by the
operator, local flow config/bindings may contain the credential itself or a
secret reference needed to run on this machine. That does not make it acceptable
to expose the secret elsewhere: chat, reports, compile notes, logs, validation
output, and generated default configuration must stay redacted.

When you report a missing setup item, say what the operator needs to decide or
provide. For example:

- "Which Zendesk account should this flow use?"
- "The flow needs permission to read and update Zendesk tickets."
- "Where should the daily summary be sent?"
- "I found the Telegram route and tested it."

Avoid defaulting to wording such as `zendeskApiKey`, `operator_notify`,
`bindingGaps`, `FLOWDOWN_RUNTIME_ENDPOINT`, "payload", "schema", "grant", or
"runtime bridge" in operator-visible text.

Source-required agent judgement is mandatory. If the Flowdown source says to use the default agent, a named agent, an LLM, or agent judgement for classification, review, drafting, approval preparation, research, interpretation, or any other decision, the artifact must call the runtime agent interface for that work. Do not replace a source-required agent call with local deterministic rules or heuristics just because the answer seems obvious. If the required agent call cannot be implemented with the current runtime surface, stop compilation and report the missing runtime bridge.

For plain LLM judgement that does not need tools, skills, workspace actions, domain memory, or a named specialist, use the `passthrough` agent. In CLI artifacts this normally means omitting `--agent` from `flowdown call-agent`; the runtime defaults omitted agent calls to `passthrough`. Specify `--agent passthrough` only when being explicit is clearer. Use named agents only when the source names one or the work needs that agent's tools, skills, or context.

Primary business category and handling disposition are separate concepts. If a
message is a sales enquiry, support request, spam item, invoice, cancellation,
lead, or other named business type, keep that primary category for counting and
reporting even when it also needs operator attention, escalation, approval, or
manual handling. Use separate flags or lists for `needsAttention`,
`escalatedItems`, approval status, and handling disposition.

## Inputs To Read

Read these before compiling:

- `flowdown-compiler-system` for the product model, artifact boundary,
  bindings, notes, and separation of duties.
- `flowdown-tools` for gateway methods, runtime CLI/SDK calls, runtime RPC,
  provider runtime calls, management methods, command flags, outputs, and exit
  codes.
- `easy-system` as the existing Easy platform map. Load the relevant child
  skill before choosing an integration path, for example `communication`,
  `easy-flows`, `easy-gateway`, `easy-workspaces`, `user-prompt`, or
  `google-workspace`.
- `easy-flows` when you need the operator-facing Flowdown lifecycle and routing
  model.
- The specific `FLOW.md` or process description being compiled.

Also use the `OpenClaw docs` path from the base prompt when the artifact needs
OpenClaw-level behaviour: CLI message commands, channel capabilities, plugin
SDK contracts, gateway behaviour, or provider/plugin implementation details.
Read the relevant docs there before writing code that depends on those shapes.
The Easy platform model still comes from skills, not from the OpenClaw docs.

Load these skills by name through the platform skill loader first. Do not
inspect guessed filesystem paths such as a global skills directory. Some
Flowdown support skills, including `flowdown-compiler-system`, are child
skill-data entries and are intentionally not normal user-visible skills. If
the skill content is already present in the prompt, treat it as loaded.

Do not write environment or skill-discovery notes into `compilation-notes.md`.
That file is for flow-specific compile knowledge: architecture choices,
binding decisions, integration contracts, tool call shapes, tests, and known
pitfalls for this flow. A guessed missing skill path is not flow knowledge.

For JavaScript artifacts, also read `references/js-artifact-guidelines.md` in this skill.

When unsure about the expected output style, read `references/daily-support-email-review-example.md` for a compact worked example.

For a complete source-to-artifact example, inspect `examples/random-number-files/`. It shows a JavaScript artifact that calls an agent once with strict JSON, loops three times, writes three files, logs continuously, supports debug mode, saves a final result, and deliberately touches every current `flowdown` CLI command.

## Compile Workflow

1. **Understand the source flow.**
   Identify the goal, trigger, inputs, required systems, output, agent judgement points, operator gates, failure handling, risky actions, and `## Healing` policy. If the source is too vague to compile safely, stop and ask for the missing business rule.

2. **Choose the artifact shape.**
   Default to a small Node source project, not a disposable one-file script. Use one `.mjs` entrypoint plus helper files when they make the program clearer. The entrypoint must run as a normal local program and must not depend on hidden agent context.

   Required generated files for normal compilations:

   - `artifact.mjs` -- executable entrypoint
   - `default-config.json` -- safe default settings and tunable parameters
   - `config.schema.json` -- JSON Schema for runtime configuration
   - `binding-requirements.json` -- extracted binding slots and required permissions
   - `trigger-subscriptions.json` -- structured event/cron/provider
     subscriptions compiled from `FLOW.md` trigger intent
   - `artifact.smoke.test.mjs` -- focused mini test suite or smoke test
   - `compile-report.json`
   - `build-manifest.json`
   - `compilation-notes.md` -- source-adjacent notes beside `FLOW.md`, updated for the next compiler run

   Generate additional `src/*.mjs` files when the program has more than trivial logic. Keep this source in the build output so the next compile can inspect, modify, and reuse the existing implementation instead of rewriting from scratch. If the compiler prompt includes an existing source directory or previous build source, use it as the starting point and patch it deliberately.

   Before choosing an implementation, look for `compilation-notes.md` in the
   same directory as the source `FLOW.md`. If it exists, read it as prior
   compiler context. Use it to avoid rediscovering previous architecture,
   binding decisions, confirmed integration contracts, tool decisions, test
   strategy, and known pitfalls.
   Do not treat it as higher authority than `FLOW.md`, the specs, bindings, or
   the current task. If it conflicts with the source flow, report the conflict.
   Do not use other flows' build directories, compile reports, tests, manifests,
   or artifacts as a shortcut. Packaged examples inside this skill are allowed
   for style only; workspace sibling-flow artifacts are not.

3. **Map Flowdown to code.**
   Convert readable process steps into ordinary program structure:
   - loops for repeated work
   - functions for named business actions
   - `try` / `catch` for error handling
   - local variables or files for transient state
   - runtime calls for visibility and Easy-specific powers

   Runtime input must be mapped from the contract in `flowdown-tools` and
   `flowdown-compiler-system`. Provider-triggered runs receive
   `EASY_FLOW_INPUT_JSON` as `{ "trigger": { ...metadata }, "payload": {
   ...business data } }`. Read provider event details such as emails, webhook
   bodies, file changes, or API records from `input.payload`. Use
   `input.trigger` only for runtime metadata such as event type, event id,
   provider id, and trigger reason. Do not search for provider event fields at
   the input root unless the flow is explicitly a manual run with that
   documented shape.

   Convert the trigger into structured routing metadata at compile time. The
   runtime should know which event family starts this artifact, such as
   channel-message, provider event, cron schedule, webhook, or manual run,
   without re-reading plain-English prose. Any detailed business filtering
   after the event arrives belongs in the generated code and config.

4. **Implement full failure handling.**
   For every operation that can fail, decide from the specification whether to retry, escalate, skip, stop, or fail the run. If the specification does not say, stop compilation and report the missing rule.

5. **Decide setup-time work versus run-time work.**
   Before coding the artifact, decide what can be completed once by the
   compiler/coordinator and what must happen every run. Push as much safe,
   stable work as possible into setup/preflight so the generated program stays
   simple and focused.

   Good setup-time work:

   - install or declare app-local packages
   - check installed CLI commands and versions
   - verify logins/auth state with safe probes
   - resolve vault secrets or secret references into local bindings/config
   - confirm provider samples and tool schemas
   - generate static config files, schemas, prompt templates, SQL schema, and
     known endpoint/tool contracts
   - create small deterministic setup helpers or probes when ordinary code can
     discover, test, transform, or validate something more reliably than an LLM
   - run smoke tests, mock tests, and approved live probes

   The compiler may write temporary or source-controlled setup helpers as part
   of the build when that is the sensible way to reduce runtime complexity. Use
   these helpers for mechanical checks: discovering installed commands, reading
   config files, validating JSON, probing SDK clients, sampling provider input,
   checking database migrations, or proving a CLI/API call shape. Keep them
   small, deterministic, and recorded in the compile report. If a helper is
   useful for future recompiles, keep it in the artifact source tree or
   describe it in `compilation-notes.md`; otherwise treat it as disposable
   evidence.

   Use an LLM for this phase only when the work is genuinely judgement-heavy:
   choosing between plausible approaches, interpreting unclear business policy,
   summarising a human-facing setup issue, or designing a test strategy. Do not
   spend LLM calls on checks that a CLI command, package manager, small script,
   JSON Schema validator, or mock test can answer directly.

   Run-time code should not rediscover stable environment facts on every run.
   It should validate that prepared tools/config still exist, call the
   confirmed tool/API/runtime method, and handle changed or unavailable systems
   explicitly.
   It should load the already prepared config/bindings/contracts, validate they
   still exist, then do the live business work. It still needs clear error
   handling for missing/expired credentials, changed tool contracts, service
   outages, and data-specific failures.

   Record this decision in `compile-report.json` as a setup/runtime split and
   preserve useful setup facts in `compilation-notes.md`.

6. **Add non-destructive test mode.**
   Every artifact must support a safe test mode that exercises the control-flow
   backbone without real external side effects. Test mode should:

   - load mock or supplied input payloads
   - cover the important `IF`/`ELSE` branches from the source flow
   - replace sends, writes, updates, deletes, money movement, and other side
     effects with recorded test events
   - still call the same internal functions and validation paths the real run
     uses wherever safe
   - prove runtime logging, result capture, error handling, and stop/heartbeat
     handling

7. **Use JSON configuration deliberately.**
   Every artifact must accept runtime configuration without recompilation. Load configuration from these sources in this order:

   1. `default-config.json` generated with the artifact
   2. optional JSON at `FLOWDOWN_FLOW_CONFIG_JSON`
   3. optional JSON file at `FLOWDOWN_FLOW_CONFIG_PATH`
   4. optional `config` object inside `EASY_FLOW_INPUT_JSON`

   Validate the merged configuration against `config.schema.json` before doing work. Put operational parameters in config instead of hard-coding them: inbox names, polling limits, batch sizes, timeouts, retry counts, notification destinations, dry-run switches, API endpoint names, and feature flags. Do not put secrets in `default-config.json`; secrets must come from the local environment, provider runtime token, run context, credential store, local operator-managed bindings/config, or another approved host mechanism. Generated defaults must never contain raw secrets.

8. **Extract and validate bindings.**
   Identify every business tool or resource in the source that needs a concrete
   resource: inboxes, senders, approval channels, guidance documents, logs,
   databases, providers, APIs, notification channels, and durable stores. Write
   those slots to `binding-requirements.json` with the source phrase, kind,
   required flag, permissions, and validation rules.

   Load resolved bindings from `flows/<flow-name>/bindings.json` and the runtime
   binding environment described in `flowdown-compiler-system`. Validate them before
   work starts. Required unresolved bindings must appear in `bindingGaps` in the
   compile report, and the build must not be accepted for production while any
   required binding gap remains.

   Before marking a binding unresolved, try to resolve it from prior bindings,
   provider definitions, saved credentials, previous compilation notes, accepted
   build config, and the job brief. If it is still missing, describe the needed
   value in human language for the coordinator. Do not tell the coordinator to
   ask for `value`, `key`, or raw internal property names.

   A binding may mix strict config properties and prompt properties. Strict
   values are ordinary JSON. Prompt properties must have names prefixed with
   `llm:`. Example:

   ```json
  {
    "allowAutomaticReplies": true,
    "maxEmailsPerRun": 50,
    "llm:classificationPrompt": "Classify each customer message using the approved support guidance. If uncertain, escalate."
  }
   ```

   Do not use run input such as `input.emails` or `input.supportGuidance` as a
   hidden substitute for missing production bindings. Manual input is allowed
   only for explicit dry runs or tests.

   If the compiler session is operating under a coordinator and missing values
   must be collected, stop with a clear binding request for the coordinator.
   The coordinator asks the operator through `user_prompt`; the compiler does
   not turn missing values into chat assumptions.

9. **Use a proper local datastore for durable app state.**
   If the flow needs to remember anything across runs, use a real datastore rather than ad hoc JSON scratch files. The normal local default is SQLite owned by the compiled mini-app. Use `FLOWDOWN_APP_DATA_DIR` as the writable durable directory and create a database such as `app.sqlite` or `<flow-name>.sqlite` there.

   Recommended model:

   - one app database per workspace and flow for durable operational state
   - rows keyed by `runId`, source ids, message ids, or provider event ids when state is per run or per source item
   - schema creation and lightweight migrations at startup
   - indexes for idempotency and lookups such as processed emails, sent notifications, last seen cursors, or retry history
   - tests that use a temporary database path

   Do not write to Easy's orchestration SQLite database directly. That database is owned by the platform. Use Flowdown runtime calls for run logs, events, status, progress, and final results. Use the app database for the mini-app's own durable operational state.

   If the flow truly has no durable state, state that in the compile report. If a flow needs state but the target environment has no durable data directory or database library, report a source/runtime gap instead of faking persistence with unstable files.

10. **Plan tools and integrations before coding.**
   For every external action, pick the correct tool or integration path and record it in the compile report:

   - provider payload: event business data already delivered to the run
   - Easy platform tool: an already configured system tool or channel such as operator notify/ask, Telegram, Slack, email, workspace files, vault, or a custom operator-defined tool exposed to Flowdown through `flowdown tool`
   - installed host CLI/tool: a normal command-line tool already present on the
     machine, such as a Google Workspace CLI, Zendesk CLI/client, `gh`, `gcloud`,
     `aws`, `curl`, or another operator-installed tool
   - app-local package: a dependency owned by the generated mini-app, recorded
     in its source project metadata such as `package.json`
   - direct integration: a local API/client/SDK only when no Easy platform tool exists and the binding explicitly supplies the configuration
   - Flowdown runtime command: `log`, `status`, `progress`, `event`, `call-agent`, `result`, or `heartbeat`
   - Flowdown runtime RPC: an allowed run-scoped method that is documented in the runtime/tool specs
   - provider runtime RPC: only for provider artifacts, not normal flow runs
   - agent call: judgement, drafting, classification, interpretation, research, or review
   - missing tool/integration: a source, binding, runtime bridge, or local setup gap that blocks working execution

   The compiler must know the difference between Easy gateway management methods, operator-chat tools, and runtime tools available to generated programs. Methods such as listing providers, accepting builds, starting runs, or approving triggers are management operations for agents/UI/coordinators. Operator-session tools are not automatically available inside a run. A generated flow artifact should use the Flowdown runtime tool bridge, normally `flowdown tool <tool-name>`, to call configured Easy tools/channels.

   Before writing code, run a Flowdown CLI/runtime preflight where the host
   allows it:

   - `flowdown doctor` to prove the CLI is installed.
   - `flowdown commands` to record installed command families.
   - `flowdown bindings check --requirements-file ... --bindings-file ...` once
     binding requirements and resolved bindings exist.
   - `flowdown tool list` and `flowdown tool describe <name>` for every planned
     runtime tool.
   - `flowdown tool probe <name>` for safe contract checks. Use
     `flowdown tool probe <name> --live` only when the operator or test plan has
     allowed a live probe.

   If the CLI, runtime bridge, tool descriptor, probe, or binding check is not
   available, record that as a blocked preflight item. Do not compensate by
   asking an LLM or agent to perform deterministic tool work.

   For host CLIs and packages, do the same kind of preflight:

   - identify the exact command or package name the generated program will use
   - check whether it is already installed (`--version`, `help`, package
     metadata, or the language's package manager)
   - verify the relevant auth/config state with a safe command where possible
   - if missing and safe to install locally, add it as an app-local dependency
     or documented setup step and run the install/test
   - if global installation, OS packages, OAuth login, or account setup is
     needed, stop and ask/notify the operator with the precise setup required
   - record the command path, version, auth/config source, install command,
     and safe probe result in `compile-report.json` and `compilation-notes.md`

   Before writing code that depends on a tool, provider payload, runtime method,
   direct API, SDK, or secret-backed binding, confirm the exact integration
   contract. This is an implementation preflight, not a final test. Record:

   - the command, method, tool name, provider event type, endpoint, or SDK call
   - request JSON shape and required fields
   - response JSON shape, success markers, and failure markers
   - required config keys, binding slots, and `secretRef` names
   - whether the contract was proven by a live safe probe, a local mock, a
     provider sample, existing `compilation-notes.md`, or is blocked
   - the evidence path or transcript summary

   For Flowdown CLI commands, the exact argument shape is part of the
   integration contract. Check the installed/public contract through
   `flowdown commands`, `flowdown doctor`, `flowdown tool describe`,
   `flowdown-tools`, or a safe real invocation. Do not infer flags from a
   different command. For example, `flowdown tool` uses `--json`, but
   `flowdown event` uses `--payload-json` or `--payload-file`. A build that
   only proves these calls through a `TEST_MODE` stub has not proven the real
   command contract.

   Record this proof in `runtimeCommandContracts` in `compile-report.json`.
   Each entry must name the command family, exact argv/options shape, checked
   source, evidence, and whether the generated source uses that same shape.
   Production acceptance rejects missing contracts or mismatched flags before
   the build is saved.

   If previous `compilation-notes.md` contains a confirmed contract for the same
   source need, binding slot, and tool/API shape, reuse it as the starting point
   and run only a cheap compatibility check when possible. Do not rediscover the
   whole contract unless the source, binding, tool version, provider event
   shape, or runtime spec changed.

   If the contract cannot be confirmed, do not guess. Put it in `toolPlan` and
   `integrationContracts` as blocked and stop production acceptance.

   Example: if the flow says "send the Telegram summary", the artifact should prefer the operator-channel tool that already knows how to fan out through configured Telegram, Slack, and in-app routes. The binding should identify the business destination, urgency, and message policy, not raw bot code. The artifact should call the documented Flowdown runtime tool bridge, for example `flowdown tool operator_notify`, when that bridge exists.

   It must not write a new Telegram client when Easy already has a configured Telegram/operator-channel path. It must not ask `main`, `coordinator`, or another agent to "send this Telegram message" unless the Flowdown source explicitly requires agent judgement before sending and a separate deterministic sending tool still exists. If the existing platform tool is not exposed to Flowdown yet, report a missing tool bridge instead of compiling a new ad hoc integration or an LLM workaround.

11. **Implement deterministic integrations directly.**
   Use deterministic calls for mechanical work, but prefer existing Easy platform tools over rebuilding integrations. If the flow needs to read an inbox, the artifact should read the provider payload or call the configured mailbox tool. If it needs to notify the operator, it should use the operator-channel runtime tool rather than raw Telegram code. If it needs to write reports, it should use the workspace/file tool exposed to the run or direct local file writes where that is the documented runtime surface. LLM calls are for reasoning, judgement, drafting, interpretation, summarisation, classification, or review, not for doing deterministic IO on behalf of the program.

   If direct integration is impossible because the source does not name the system, the config is missing, or the runtime does not expose the required tool, stop and report the missing item in `sourceGaps` or `unresolvedAssumptions`.

12. **Use Flowdown runtime calls deliberately.**
   Generated local artifacts should use the `flowdown` CLI or `FlowdownRuntime` SDK. At minimum:
   - log meaningful milestones
   - update status during long phases
   - set progress for batches
   - heartbeat inside long loops
   - call agents for every source-required judgement point
   - call agents for judgement-heavy work when the source leaves the implementation choice open
   - save one final result
   Use only tool commands and flags documented in `flowdown-tools`. If a needed
   tool is missing from that skill's public contract, stop and report the
   missing surface instead of inventing one.

   For agent calls, timeout values are milliseconds. The canonical CLI flag is `--timeout-ms`. Do not use `--timeout-seconds`, `--timeoutSeconds`, natural-language timeout flags, or undocumented aliases.

13. **Add debug support.**
   Every artifact must support debug mode through `FLOWDOWN_DEBUG=1` and `--debug`. In debug mode, emit `debug` level Flowdown logs for internal decisions, payload summaries, retry state, branch choices, and integration boundaries. If `FLOWDOWN_DEBUG_LOG_PATH` is set, also write an artifact-local JSONL debug log there. Do not write secrets, tokens, full credentials, or unnecessary customer data to debug logs.

14. **Prefer structured agent results.**
   When code needs a machine decision from an agent, pass a JSON Schema. Treat invalid schema responses, timeouts, and failed calls as explicit branches in the program.

15. **Generate and run a mini test suite.**
   Produce `artifact.smoke.test.mjs` or an equivalent small local test file. It must test the important deterministic paths without calling real external services or real LLMs. Mock the `flowdown` CLI, external API clients, provider payloads, and agent responses. At minimum, test config loading/validation, one successful path, one failure/skip/escalation path, and final result shape. If the source includes agent judgement, test the structured-response handling with a fake valid response and a fake invalid/timeout response.

16. **Revalidate the produced code.**
   After generating code, do a second sweep against the source `FLOW.md`. Confirm every step, branch, gate, output, failure path, and runtime call is implemented exactly once in the right place. Fix any mismatch before reporting done.

17. **Update compilation notes.**
   Write or update the canonical `compilation-notes.md` beside the source
   `FLOW.md` before handing off to validation. This file belongs to the flow,
   not to this compile attempt. Compile/build directories may contain evidence
   copies or links, but the reusable notes that future compilers read must live
   at `flows/<flow-name>/compilation-notes.md`.

   Include:

   - current source hash and compile attempt date
   - artifact shape and main source files
   - binding slots and important resolved binding decisions, without secrets
   - tool plan summary, especially Easy platform tools and direct integrations
   - confirmed integration contracts: exact request/response shapes, evidence,
     and what can be reused by the next compile
   - real Flowdown/OpenClaw/CLI command shapes that were checked, including
     flags and safe probe evidence
   - config schema summary and important tunable values
   - durable state design and database/schema notes
   - LLM/agent use cases and why they are judgement calls
   - provider input shape and trigger assumptions, if relevant
   - tests produced and how to run them
   - validation findings or expected acceptance follow-up
   - known pitfalls, deliberate tradeoffs, and safe future refactor notes

   Do not include secrets, raw tokens, private customer payloads, or stale
   instructions that override `FLOW.md`. If a previous notes file contained
   obsolete or conflicting details, rewrite it clearly rather than appending
   confusion.

18. **Register and run only through acceptance.**
   The local `flowdown` CLI is for code that is already running inside a Flowdown run. It is not the build registration API. In normal orchestrated compilation, do not register or start the build yourself. Write `build-manifest.json` and let the coordinator's validation and acceptance stage call `flow.build`.

   If the operator has explicitly asked for manual registration outside the
   managed compile job, report that this bypasses the normal acceptance workflow
   and ask the coordinator to handle acceptance through the documented gateway
   management methods in `flowdown-tools`.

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
       "filesGenerated": [
         "artifact.mjs",
         "default-config.json",
         "config.schema.json",
         "binding-requirements.json",
         "artifact.smoke.test.mjs",
         "compile-report.json",
         "build-manifest.json",
         "../compilation-notes.md"
       ],
       "sourceFiles": ["artifact.mjs"],
       "configFiles": ["default-config.json", "config.schema.json"],
       "bindingFiles": ["binding-requirements.json"],
       "testFiles": ["artifact.smoke.test.mjs"],
       "notes": {
         "path": "flows/flow-name/compilation-notes.md",
         "previousNotesRead": true,
         "updatedForSourceHash": "sha256-of-FLOW.md",
         "containsSecrets": false
       },
       "runtimeCalls": ["log", "status", "progress", "result", "heartbeat"],
       "runtimeUse": {
         "agents": [],
         "providers": [],
         "externalHosts": [],
         "runtimeRpcMethods": []
       },
       "toolPlan": [],
       "integrationContracts": [],
       "persistence": {
         "usesDatabase": false,
         "reason": "No durable app state required."
       },
       "llmUseCases": [],
       "directIntegrations": [],
       "bindingGaps": [],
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

19. **Produce the acceptance compile report.**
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
     "filesGenerated": [
       "artifact.mjs",
       "default-config.json",
       "config.schema.json",
       "trigger-subscriptions.json",
       "artifact.smoke.test.mjs",
       "compile-report.json",
       "build-manifest.json",
       "../compilation-notes.md"
     ],
     "sourceFiles": ["artifact.mjs", "src/integrations.mjs"],
     "configFiles": ["default-config.json", "config.schema.json"],
     "bindingFiles": ["binding-requirements.json"],
     "testFiles": ["artifact.smoke.test.mjs"],
     "notes": {
       "path": "flows/support-email-review/compilation-notes.md",
       "previousNotesRead": true,
       "updatedForSourceHash": "sha256-of-FLOW.md",
       "containsSecrets": false,
       "summary": [
         "artifact structure documented",
         "bindings and tool decisions documented",
         "tests and known pitfalls documented"
       ]
     },
     "runtimeCalls": ["log", "status", "progress", "result", "heartbeat", "call-agent"],
     "runtimeUse": {
       "agents": ["passthrough"],
       "providers": [],
       "externalHosts": [],
       "runtimeRpcMethods": []
     },
     "runtimeCommandContracts": [
       {
         "command": "event",
         "argvShape": ["<eventType>", "--payload-json", "<json>"],
         "checkedBy": "flowdown commands",
         "evidence": "evidence/flowdown-commands.txt",
         "usedBySource": ["artifact.mjs"]
       }
     ],
     "triggerSubscriptions": [
       {
         "kind": "event",
         "eventType": "channel.message",
         "channel": "telegram",
         "state": "active",
         "businessFiltering": "implemented in artifact.mjs",
         "testEvidence": "artifact.smoke.test.mjs"
       }
     ],
     "toolPlan": [
       {
         "sourceNeed": "send Telegram summary",
         "toolPath": "easy-platform-tool",
         "bindingSlot": "operatorSummaryNotification",
         "runtimeTool": "operator_notify",
         "runtimeMethod": null,
         "agent": null,
         "acceptanceStatus": "resolved"
       }
     ],
     "integrationContracts": [
       {
         "sourceNeed": "send Telegram summary",
         "bindingSlot": "operatorSummaryNotification",
         "kind": "flowdown-tool",
         "name": "operator_notify",
         "requestShape": {
           "message": "string",
           "urgency": "fyi|normal|critical"
         },
         "responseShape": {
           "ok": "boolean",
           "requestId": "string?"
         },
         "requiredConfig": [],
         "requiredSecrets": [],
         "evidence": {
           "status": "confirmed-from-notes-and-compatible",
           "path": "flows/support-email-review/compilation-notes.md"
         }
       }
     ],
     "persistence": {
       "usesDatabase": true,
       "engine": "sqlite",
       "location": "FLOWDOWN_APP_DATA_DIR/app.sqlite",
       "schemaFiles": ["src/schema.sql"],
       "durableState": ["processed message ids", "last seen cursor"]
     },
     "llmUseCases": [
       {
         "purpose": "classify customer intent",
         "agent": "passthrough",
         "whyLlmIsNeeded": "business judgement is required by FLOW.md"
       }
     ],
     "directIntegrations": [
       {
         "system": "support mailbox",
         "implementation": "provider payload or configured mailbox client",
         "configKeys": ["inboxName", "maxEmails"]
       }
     ],
     "bindings": {
       "requirementsFile": "binding-requirements.json",
       "resolvedFile": "bindings.json",
       "requiredSlots": ["supportInbox", "approvalChannel", "reviewLog"],
       "resolvedSlots": ["supportInbox", "approvalChannel", "reviewLog"],
       "llmPromptBindings": ["autoReplyPolicy.llm:classificationPrompt"]
     },
     "resultContract": {
       "finalFields": ["reviewedCount", "summary"],
       "itemCardinality": ["reviewLogEntries has exactly one entry per reviewed email"]
     },
     "testMode": {
       "nonDestructive": true,
       "acceptanceSmokeInput": {
         "trigger": { "type": "validation", "reason": "acceptance_smoke" },
         "payload": {}
       },
       "branchCoverage": ["no items", "safe automatic path", "operator approval path", "failure path"],
       "sideEffectsMocked": ["external sends", "record updates"]
     },
     "bindingGaps": [],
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

   `bindingGaps`, `sourceGaps`, and `unresolvedAssumptions` must be empty for
   an accepted production build. If any list is non-empty, still write the
   report, but the build must not be accepted. `stepMappings` must include every
   source step by exact step name. `resultContract` must list the exact final
   fields and any cardinality rules from the source.

   `bindings` must show which required slots were extracted, which were
   resolved, and which resolved properties are model-facing prompt properties.
   Prompt properties must be listed by key and must have used the `llm:`
   property-name prefix in the binding document.

   `notes` must show whether an existing `compilation-notes.md` was read and
   whether the notes were updated for the current source hash. Validation must
   fail if the notes are missing, stale, or contain obvious secrets.

   `llmUseCases` must list every runtime LLM or agent call and why it is true
   judgement rather than deterministic IO. `directIntegrations` must list
   every non-LLM integration or Easy platform tool the program uses or
   expects through provider payloads/configuration. A build that uses an agent
   as a generic email, messaging, file, database, or API adapter must not be
   accepted.

   `toolPlan` must list every external system or Easy platform tool
   the artifact depends on, including operator notifications, Telegram, email,
   files, provider payloads, runtime RPC methods, operator prompts, and agent
   calls. For each item, state whether it is resolved through an existing Easy
   tool, missing from bindings, missing from the runtime bridge, or
   intentionally handled by a provider before the run starts.

   `integrationContracts` must prove the exact call shapes behind the
   `toolPlan`. A contract may be confirmed by a safe live probe, provider
   sample, local mock, or current `compilation-notes.md` when it still matches
   the source and bindings. Blocked or unknown contracts must prevent production
   acceptance.

   `persistence` must state whether the mini-app uses a database. If it does,
   name the engine, location, schema/migration files, and what durable state it
   stores. If it does not, explain why no durable app state is required.

   `triggerSubscriptions` must list the structured routing contract for every
   non-manual trigger. Include the intended default state when it is not the
   normal active state. Do not rely on runtime matching of the readable trigger
   prose as the production contract. After validation passes, platform
   acceptance registers these subscriptions; do not leave registration as a
   manual follow-up unless acceptance reports that no subscriptions were
   registered or that one was intentionally draft/disabled.

   `testMode` must describe how the artifact can run without destructive
   external side effects and which important branches are covered. It must
   include an `acceptanceSmokeInput` object that the platform can use for a
   real non-destructive start of the artifact before accepting the build.

   If a final result field is defined as one entry per source item, produce one
   canonical entry per item in that field and update or merge it as more details
   become known. Do not append extra action-specific entries to the same final
   result list. If an audit trail needs multiple rows per item, use a separate
   internal/debug/audit field that does not violate the named final result
   field.

## Artifact Contract

Every local artifact must:

- read input from `EASY_FLOW_INPUT_JSON`
- load and validate JSON configuration from `default-config.json`, optional Flowdown config environment values, and `input.config`
- load and validate Flowdown bindings from `bindings.json` and runtime binding environment values
- keep source-adjacent `compilation-notes.md` updated for future compiler sessions, without secrets or stale source overrides
- include structured trigger subscription metadata for non-manual starts
- use a documented tool path for every gateway/tool/platform action, prefer existing Easy tools the operator has configured, and report a missing runtime bridge instead of relaying deterministic work through an LLM
- use `FLOWDOWN_APP_DATA_DIR` for durable mini-app data when persistent state is needed
- use `EASY_RUN_ID` only through the CLI or SDK unless direct RPC is necessary
- treat `FLOWDOWN_RUNTIME_ENDPOINT` and any bridge token such as `FLOWDOWN_CAPABILITY_GRANT` as runtime-provided values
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
- implement deterministic IO through existing Easy tools, provider payloads, configured clients, or runtime RPC rather than through LLM delegation
- reject missing required production bindings instead of replacing them with fake run input
- use only `llm:`-prefixed binding properties as LLM/agent prompt material
- use a proper datastore, normally SQLite, for durable operational state across runs
- include a mini test suite that can run without live external services or real LLM calls
- include a non-destructive test mode for branch and control-flow coverage
- exit with code `0` only when the run completed successfully

## Agent Call Rules

Use an agent call when judgement, interpretation, drafting, review, research, or ambiguous classification is required. Do not call agents for deterministic mechanics the program can do itself unless the source explicitly requires an agent for that work.

When the source explicitly requires agent judgement, that call is not optional. Deterministic code may prepare context, enforce hard safety rules, validate the structured response, and decide what to do with invalid or timed-out responses. It must not replace the required agent decision with local rules.

Default to `passthrough` for raw LLM judgement. Omit `--agent` in `flowdown call-agent` unless the flow names a specialist or the task genuinely needs agentic overhead such as tools, skills, workspace actions, or domain memory.

Never ask the main agent or a named agent to read an inbox, send Telegram, fetch a record, write a file, call an API, or perform other mechanical IO simply because the generated code does not have an integration. That is a compile failure or missing tool/integration, not a valid architecture.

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
- Do not use LLM calls as substitutes for missing integrations.
- Do not hard-code operational parameters that should be changeable through JSON config.
- Do not generate source that future compilers cannot inspect and maintain.
- Do not write to the platform orchestration database directly. Generated mini-apps own their app database; Easy owns its orchestration database.

## Revalidation Checklist

Before declaring the artifact complete, re-read the generated code and check it against the source flow:

- Every source step is implemented.
- Every source branch condition is represented.
- Every required input is read and validated.
- JSON config is loaded, merged, validated, and used for tunable behaviour.
- Binding requirements are extracted, resolved, validated, and reported.
- Required production bindings have no gaps.
- Any binding property used as LLM or agent prompt text is prefixed with `llm:`.
- Durable state uses an app-owned datastore, normally SQLite under `FLOWDOWN_APP_DATA_DIR`, or the compile report explains why no durable datastore is needed.
- Provider-triggered business data is read from `input.payload`, with `input.trigger` used only for metadata.
- Trigger intent is represented as structured subscription metadata for
  runtime routing, not as prose the runtime must guess from.
- Every external system and Easy platform action has an explicit tool path: provider payload, Easy platform tool, direct integration, runtime command, runtime RPC, or agent judgement.
- Runtime RPC calls are documented runtime methods; management methods are not called from normal flow artifacts.
- Every required output is produced in the final result.
- Every final result list has the source-required item cardinality, with no duplicate canonical entries for one source item.
- Every risky action follows the specified approval or escalation path.
- Every agent call has a clear prompt, timeout, and structured schema when machine-readable output is needed.
- Every source-required agent call is present and cannot be bypassed by a deterministic shortcut.
- Every LLM call is justified as judgement in `llmUseCases`.
- Deterministic IO is implemented directly or reported as a missing integration; no agent is used as an API adapter.
- Every loop has progress reporting and a stop/heartbeat check.
- Heartbeat handling parses CLI JSON and checks `stopRequested === true`, not string matching against stdout.
- Continuous Flowdown logs exist for meaningful phases, branches, retries, escalations, and finalisation.
- Debug mode can be enabled without changing code and does not expose secrets.
- Every external call has error handling.
- Every specified retry, skip, fail, escalation, or operator gate exists in code.
- No implementation behaviour relies on an unstated business rule.
- The artifact passes syntax checks and the most focused available runtime test.
- Every generated Flowdown CLI wrapper or SDK/runtime call has been checked
  against the real installed/public command contract. Mock-only tests are not
  enough for command syntax.
- The mini test suite exists and covers config validation, success, failure/escalation, and any structured LLM response handling.
- Non-destructive test mode covers the important `IF`/`ELSE` branches without
  real external side effects.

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

For JavaScript artifacts, the `flowdown(...)` helper must run
`FLOWDOWN_CLI_PATH` through Node when it is set. If it is not set, call
`flowdown` from PATH directly. Do not run `node flowdown`.

```js
const cliPath = process.env.FLOWDOWN_CLI_PATH;
const child = cliPath
  ? spawn(process.execPath, [cliPath, command, ...args], options)
  : spawn("flowdown", [command, ...args], options);
```

Do not spawn `FLOWDOWN_CLI_PATH` directly from JavaScript. The CLI file may not have executable file mode after deployment.

## Done Criteria

A compilation is done when:

- the artifact is saved in the chosen flow build location
- generated code has no placeholder implementation
- generated code is maintainable source, with helper modules where useful, not an opaque prompt wrapper
- generated code accepts JSON config without recompilation
- generated code uses resolved bindings for real systems and refuses production acceptance when required bindings are missing
- generated code treats `llm:`-prefixed binding properties as prompt material and ordinary properties as strict deterministic configuration
- generated output includes structured trigger subscriptions for every
  non-manual trigger
- generated code uses an app-owned datastore for durable operational state where the flow needs memory across runs
- generated code makes no unstated business assumptions
- generated code has explicit error handling for runtime calls, agent calls, parsing, external systems, and finalisation
- generated code logs continually to Flowdown and supports debug mode
- generated code implements every source-required agent judgement point as a runtime agent call
- agent calls use schemas where machine-readable decisions are expected
- LLM calls are limited to reasoning/judgement and default to `passthrough` unless a specialist is truly needed
- deterministic integrations use existing Easy capabilities where available, otherwise configured direct clients, or are reported as source/runtime gaps
- every tool/gateway/platform need is represented in `toolPlan`, including Telegram or other notification channels
- long-running loops can observe stop requests
- the artifact can be started by `flow.runs.start`
- a mini test suite is generated and at least one local smoke run or focused test proves the artifact can call the Flowdown runtime
- non-destructive test mode is available and documented
- the second-sweep revalidation checklist has been completed and reported
- `compilation-notes.md` beside `FLOW.md` was read when present and updated for the current source hash
