# Flow tools and runtime methods

This page is the surface reference for [Flows](https://docs.1p.dev/parts/flows/): the agent tools, the runtime methods for builds, runs, providers, triggers, events and approvals, the bridge a running artefact calls, and the `flowdown` CLI.

Setting a flow up is a conversation. The assistant drives the same tools and runtime methods listed here, and Settings > Activity > Flows (`/manage/flows`) is where the result is seen and adjusted. Flows are early access.

## Four surfaces, and which one is for what

| Surface | Who calls it | Defined in |
| --- | --- | --- |
| Agent tools (`flow_*`, `flowdown_*`, `list_flows`) | an agent in a session, subject to tool policy | `runtime/src/agents/tools/flowdown/` and `runtime/src/gateway/player-one-registrations/runtime/` |
| Management methods (`flow.build`, `flow.runs.*`, `flow.providers.*`, `flow.events.*`, `flow.providerState.*`, `flowdown.*`) | the build chat, the compile job, the web UI and tests | `runtime/src/gateway/player-one-registrations/` and `runtime/src/flowdown/rpc.ts` |
| Runtime verbs (`flow.runtime.*`, `webhook.*`) | a running artefact, through the SDK, the CLI or the method directly | `runtime/src/gateway/player-one-registrations/runtime/` and `runtime/src/gateway/player-one-registrations/webhooks/` |
| The `flowdown` CLI | an artefact in any language, plus four local-only commands safe from any shell | `runtime/assets/flowdown/runtime/cli/flowdown.mjs` |

The `flowdown-tools` skill draws the line, and the code holds it. Management methods are not for artefacts: an artefact never calls `flow.build` or `flow.providers.setState`, and never writes the contacts directory. It reads contacts through `flow.runtime.contacts.*` and asks a person for anything else, because contacts writes go through one agent tool, `contacts_manage`. Runtime verbs are not for agents either: an agent does not call a verb on someone else's run, it reports into one with `flow_response`.

Every `flow.*` and `flowdown.*` method is classified `operator.write` in `runtime/src/gateway/method-scopes.ts`. There is no read-only subset of the flow surface.

## Agent tools

Tools are registered in two places: `runtime/src/agents/tools/core-tools-install.ts` for the authoring, trigger and inventory tools, and `runtime/src/gateway/player-one-registrations/install.ts` for the run, build and variant tools. Registration is not reachability. The "Granted to" column below is the tool policy in `runtime/src/agents/tools/policy/agent-groups-access.ts`, and five registered tools are deliberately granted to nobody.

### Running and inspecting a flow

| Tool | What it does | Key parameters | Granted to |
| --- | --- | --- | --- |
| `flow_describe` | Discover before calling. Returns `{flow: {name, description, longDescription, requirements, setup, triggers, entryPoint?, directCallable, howToInvoke}}`. Read `directCallable` first; when true, `entryPoint.inputSchema` is the input contract. A non-empty `setup` names steps to do before the first run. | `workspaceId`, `flowName` | main, coordinator, worker |
| `flow_runs_start` | Start a compiled flow with typed input. Returns `{run: {id, flowName, status}}`. Refusal codes: `no_artifact` (nothing built and no explicit artefact), `artifact_unavailable` (the build's files are gone), `not_direct_callable` (the source has no `## Entry Point`), `use_flow_step` (an llm-stepped flow). A hand-written artefact skips the entry-point gate by passing `artifact`. | `workspaceId`, `flowName`, `input`, `artifact` (`{command, args, cwd}`), `agentId`, `backbone` | main, coordinator, worker |
| `flow_runs_get` | One run's record: status, `terminalReason`, output and wait state. The id comes from `flow_runs_start`, `flow_runs_list` or `flow_build.acceptance.smokeRunId`, never a `flow_build_*` id. | `runId` | main, coordinator, worker |
| `flow_runs_events` | The event timeline for one run, the same data the run page shows. For `runtime_log` entries the level is in `payload.level`. | `runId`, `since` (ms), `kinds`, `limit` (default 1000, max 10000) | main, coordinator, worker |
| `flow_runs_tree` | Walk parent and child runs from a root id, with their combined event stream. Use it when a flow spawned sub-runs through `RUN FLOW` or `ask_flow`. | `runId` | main, coordinator, worker |
| `flow_runs_list` | Recent runs, most recent first. | `workspaceId`, `flowName`, `status` (string or array), `limit` (default 50, max 500), `offset` | main, coordinator |
| `flow_runs_clear` | Delete terminal run history and its events and waits. Running, suspended and `awaiting_child` runs are never deleted and come back as `skipped`. Returns `{deleted, skipped, eventsDeleted, waitsDeleted}`. | `workspaceId` (required), `flowName`, `status`, `olderThanMs` | nobody |
| `flow_step` | Drive an llm-stepped flow inline. The harness resolves branching and hands back one step briefing at a time. | `action` (`start`, `complete`, `branch`, `fail`, `return`, `stop`, `whereami`), `flowName`, `workspaceId`, `inputs`, `runId`, `result` | nobody |
| `flow_response` | Report a result back into a run that delegated work, completing its open ask and resuming it. Works on a run of any shape. Quoting the code alone does nothing: the key is the authorisation. | `code` (the short `FL####` reference), `key` (the run's private key), `result`, `correlationId` | nobody |
| `list_flows` | Read-only inventory of flow sources across the workspaces the caller can reach. | `workspaceId` | main, coordinator |

An llm-stepped flow has a second way in that is switched off by default. Passing `backbone: "conductor"`, or setting `FLOWDOWN_CONDUCTOR_SPAWN=1`, makes `flow_runs_start` spawn the conductor backbone, which owns the durable control loop and injects the first step back into the calling session; the driver then reports each step through `flow_step`. It needs the caller's session key, and answers `no_driver_session` without one. With neither switch set, the inline path is what happens.

### Building, patching and forking

| Tool | What it does | Key parameters | Granted to |
| --- | --- | --- | --- |
| `flow_build` | The acceptance gate. Runs every declared smoke case independently under the acceptance environment, writes a `flow_builds` row and registers the manifest's trigger subscriptions atomically. Returns `{build, acceptance, triggers}`. Omit `artifact` for an `agent`-shape flow: the build instantiates the shared backbone. | `workspaceId`, `flowName`, `flowPath` (absolute; a relative path breaks trigger registration), `artifact`, `smokeRuns`, `sourceText`, `triggerSubscriptions`, `bindings` | main, coordinator, worker, then narrowed by the admission gate below |
| `flow_patch` | Change bindings values and re-accept the existing artefact without a recompile, recording the correction in the flow's `REVIEW.md`. Rejects any key not in the flow's bindings schema. Returns `{patched, build, acceptance}`. | `workspaceId`, `flowName`, `set`, `note`, `smokeTimeoutMs` | nobody |
| `flow_instantiate` | Fork a built flow to a new name with binding overrides. The variant is a first-class flow with its own directory, build row and scenarios; the source is untouched. Returns `{flowName, flowPath, flowDir, build, acceptance, inheritedFiles, overridesApplied}`. | `workspaceId`, `sourceFlowName`, `newFlowName` (kebab-case), `bindings`, `note`, `smokeTimeoutMs` | nobody |

Three roles hold `flow_build`, and the admission gate inside it narrows that to one caller. The calling agent must be the compile job's coding worker (`flowdown_build_caller_invalid` otherwise, naming coordinators, planners and ordinary chat agents), the job, run, task and worker session must all still be active, the requested `flowPath` and `workspaceId` must equal the ones sealed onto the job (`flowdown_build_scope_mismatch`), and the operator pre-flight permit must still match the current source and review hashes (`flowdown_preflight_required` or `flowdown_preflight_stale`). Revising an already accepted flow is pushed back to its original lane with `flowdown_revision_requires_resume`.

`smokeRuns` is an ordered array of independent cases, each `{name?, input? | trigger?, tape?, expectedResult: {code}}`. Cases are never flattened together. A state-machine case must name its intended successful branch as `expectedResult.code`. Every agent call a case reaches needs an exact `{for: "call_agent:conversation=<id>:step=<step>", payload}` fixture, and every child flow an `ask_flow:flowName=<name>[:step=<step>]` fixture; a missing fixture fails the case before any provider or child dispatch. The legacy top-level `smokeTape` and `smokeInput` fields are rejected, not merely discouraged (`assertFlowdownModernBuildAcceptance` in `runtime/src/flowdown/runtime/build-run.ts`).

### Authoring and pre-flight checks

| Tool | What it does | Key parameters | Granted to |
| --- | --- | --- | --- |
| `flowdown_lint` | Validate a `FLOW.md` and its sibling `REVIEW.md`. Pass 1 returns immediately; when it finds no structural errors, two independent semantic reviews run in parallel through hidden tool-less sessions and the stricter combined result returns. A `PENDING`, `INCOMPLETE` or skipped semantic pass is not a pass and cannot authorise compilation. | `path`, `workspaceId`, `flowsDir` | main, coordinator, worker |
| `flowdown_check_capabilities` | Verify the tools, skills and channels a flow needs are available, from the `## Requires` section plus the needs implied by `RUN SKILL`, `ASK OPERATOR` and `RUN JOB`. Also validates the operator pre-flight marker, the completed semantic lint, the ingress contract and the current source hash. Only a result with `readyForJobDispatch=true` carries the permit `job_create` requires. | `path`, `workspaceId`, `available` | main, coordinator, worker |
| `flowdown_check_readiness` | Non-mutating external readiness pre-flight in two phases. `prebuild` checks the ingress provider, account and adapter admission plus every declared outbound route; `activation` rechecks those and requires a compatible active or safely disabled ingress. `readyForActivation` means it is safe to enable; only `readyForLive` confirms attributable natural ingress, and trigger counters and test fires never satisfy it. Sends nothing, enables nothing, widens no policy. | `path`, `ingress` (both required), `workspaceId`, `phase`, `probe`, `requireRecentEvidence`, `evidenceSince` | main, coordinator, worker |
| `flowdown_scan_scripts` | Static scan of helper scripts a flow shells out to: hardcoded home paths, references to skills outside the workspace, bare calls to external binaries, hardcoded absolute binary paths. Compile workers must run it before `flow_build` and refuse the build on any error-severity finding. | `flowPath` | main, coordinator, worker |
| `flowdown_prepare_local_tests` | Replace a flow directory's vendored runtime with the shipped one before local tests, so an old pinned harness cannot make a correct artefact look broken. Run once before the first local test command. | `flowPath`, `workspaceId` | main, coordinator, worker |
| `flow_compilation_notes` | Write or update a flow's `compilation-notes.md` (or a provider's `provider-notes.md`) in the canonical structured shape: source hash, packages, stable connection or binding names, sample paths, decisions and pitfalls. Use it instead of a raw file write. | `sourceHash` (required), `flowName` or `providerName`, `kind`, `workspaceId`, `packages`, `credentials` | main, coordinator, worker |

### Triggers

| Tool | What it does | Key parameters | Granted to |
| --- | --- | --- | --- |
| `flow_triggers_list` | Enumerate registered trigger subscriptions. Call it first to find the id the other three need. | `workspaceId`, `flowName` | main |
| `flow_triggers_set_state` | Pause (`disabled`) or resume (`active`) one trigger without deleting it. An external channel or webhook row also needs the report id and exact ingress contract from a ready `flowdown_check_readiness` at `phase=activation`. | `id`, `state`, `readinessReportId` | main |
| `flow_triggers_unregister_flow` | Unregister every live trigger for a flow without deleting `FLOW.md` or build history. Idempotent: a repeat returns `removed: 0` and `alreadyUnregistered: true`. Not needed before a recompile, because an accepted build registers the current declarations again. | `flowName`, `workspaceId` | main |
| `flow_triggers_fire` | Fire a trigger immediately, bypassing its natural condition. For `channel.message` triggers pass `message` in the raw inbound shape and the runtime canonicalises it as it would real inbound; `payload` is the lower-level form for cron and webhook rows. | `id`, `message`, `payload` | main |

There is no re-register tool. Re-registering from current source is what an accepted `flow_build` already does. `killAll` is deliberately not exposed as a tool: it exists only as the runtime method the UI calls.

### Toolsets

Toolsets are the units an agent loads with `tools_load`, defined in `runtime/src/agents/tools/registry/toolsets.ts`.

| Toolset | Tools |
| --- | --- |
| `flow-runs` | `flow_runs_list`, `flow_runs_get`, `flow_runs_events`, `flow_runs_tree`, `flow_runs_start`, `flow_runs_clear`, `flow_describe`, `flow_step`, `flow_response` |
| `flow-triggers` | `flow_triggers_list`, `flow_triggers_unregister_flow`, `flow_triggers_set_state`, `flow_triggers_fire` |
| `flowdown-coordinator` | `contacts_manage`, `contact_lists_manage`, the six authoring tools, `flow_describe`, `flow_runs_get`, `flow_runs_events`, `flow_runs_tree`, `flow_runs_start`, `flow_triggers_list`, `list_flows` |

`flow_runs_clear`, `flow_step` and `flow_response` are advertised in the `flow-runs` toolset but clamped from every role, so loading the toolset does not make them callable. Together with `flow_patch` and `flow_instantiate` they are the five registered-but-ungranted flow tools, each with a recorded reason, and `platform-tests/unit/agent-tool-reachability-inventory.test.ts` fails the moment one of them becomes reachable.

## Management methods: builds

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flow.build` | Registered, and always refuses with `flowdown_preflight_required`. Registering a compiled artefact goes through the `flow_build` tool from a verified compiler job, and there is no other door. | none |
| `flow.builds.get` | One build row. Throws when the id is unknown. | `buildId` |
| `flow.builds.list` | Build rows, each with `sourceDeclaresEntryPoint` derived from the `FLOW.md` on disk rather than from the row, so a build compiled before entry points existed is distinguishable from a trigger-only one. | `workspaceId`, `flowName`, `status` (`built` or `failed`), `artifactAvailable`, `limit`, `offset` |
| `flow.builds.cleanup` | Prune artefact directories under the build root. | `failedOlderThanMs`, `unreferencedOlderThanMs`, `keepLatestPerFlow`, `dryRun` |

## Management methods: runs

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flow.runs.start` | Start a run from the latest accepted build or a named accepted build. An explicit artefact spec is the owner's own connection only (`artifact_requires_owner` for any other caller: an outside app, a non-owner key, software). It derives the invocation reason by the same rule the `flow_runs_start` tool uses and refuses loudly rather than starting a run that would silently do nothing. Returns `{run, build}`. | `workspaceId`, `flowName`, `input`, `artifact`, `buildId`, `projectId`, `agentId`, `flowPath`, `parentRunId`, `callerStep`, `invocationReason`, `triggeredBy` |
| `flow.runs.stop` | Terminate a run. | `runId`, `reason` (default `stopped_by_request`) |
| `flow.runs.get` | One run record. | `runId` |
| `flow.runs.list` | Run rows, filterable and project-scoped. | `workspaceId`, `flowName`, `status`, `projectId`, `limit`, `offset` |
| `flow.runs.events` | The event timeline for one run. The `kinds` filter belongs to the tool, not to this method, which takes only the three parameters listed here. | `runId`, `since`, `limit` |
| `flow.runs.clear` | Delete terminal run history. Rejects unknown parameters rather than ignoring them. | `workspaceId`, `flowName`, `status`, `olderThanMs`, `all` |

## Management methods: providers

A provider here is a trigger provider, a configured connection to one outside event source, never an AI provider. The behaviour behind these methods is on [Triggers and providers](triggers.md).

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flow.providers.list` | Every provider row, including channel adapters reconciled in as `channel-message` rows. Reconciles and rediscovers before answering. | `workspaceId`, `state` |
| `flow.providers.get` | One provider row. | `providerId` |
| `flow.providers.register` | Discover providers from workspace files and upsert their rows. | `workspaceId` |
| `flow.providers.start` / `.stop` / `.restart` | Supervise one provider's artefact process. | `providerId` |
| `flow.providers.killAll` | Stop every running provider. | none |
| `flow.providers.sample` | Run a draft provider once to capture a sample event. | `providerId` |
| `flow.providers.runs` | Supervisor run history for a provider. | `providerId`, `workspaceId`, `status`, `limit`, `offset` |
| `flow.providers.approval` | The readiness summary. Rediscovers providers first, then returns checks that each `pass`, `warn` or `block`, with `ready` true only when nothing blocks. | `providerId` |
| `flow.providers.setState` | Move a provider to `draft`, `active` or `disabled`. Recomputes the approval summary on the way to `active` and refuses while any check blocks, unless `overrideApproval` is true. A channel-adapter row only accepts `active` or `disabled`, and the change is written to the channel configuration rather than the row. | `providerId`, `state`, `overrideApproval`, `approvedBy` (default `operator`) |
| `flow.providers.events` | Events a provider emitted. `flow.events.list` is the same handler under a second name. | `providerId`, `workspaceId`, `limit`, `offset` |

## Management methods: events and provider state

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flow.events.emit` | Push one event into the dispatcher. Provider-only: it validates the type against the manifest, strips anything key-shaped from the payload, applies the declared rate limit and records the event before matching it against active subscriptions. | `providerId`, `type`, `payload`, `dedupeKey`, `occurredAt`, `agentId` |
| `flow.events.list` | List recorded provider events. | `providerId`, `workspaceId`, `limit`, `offset` |
| `flow.providerState.get` / `.set` / `.delete` | Provider-scoped durable key and value store, the cursor a poller keeps between runs. | `providerId`, `key`, `value` |

`flow.events.emit` and the three `flow.providerState.*` verbs are also registered on the artefact bridge, where a provider artefact reaches them under a provider grant rather than a run grant. That grant allows exactly seven methods: those four plus `flow.provider.credentials.request`, `.use` and `.release` (`FLOW_PROVIDER_ALLOWED_METHODS` in `runtime/src/flowdown/runtime/provider-grants.ts`). `flow.events.list` is a management read and is not on the bridge.

## Management methods: triggers

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flowdown.triggers.list` | Every registered subscription across every workspace. | none |
| `flowdown.triggers.setState` | Pause or resume one subscription, through the same activation-readiness assertion the agent tool goes through. | `id`, `state`, `readinessReportId` |
| `flowdown.triggers.testFire` | Fire one subscription immediately. For a channel trigger pass `message` as raw inbound; for cron and webhook rows pass `payload`. | `id`, `message`, `payload` |
| `flowdown.triggers.reregisterFlow` | Revive a flow's declarations from current source. It refuses a requested state of `active`: declarations come back inert, and enabling one is a separate readiness-gated `setState`. | `workspaceId`, `flowName`, `state` |
| `flowdown.triggers.unregisterFlow` | Remove every live trigger for a flow, leaving a tombstone so source discovery cannot silently reactivate it. | `flowName`, `workspaceId` |
| `flowdown.triggers.killAll` | Disable every subscription at once. The UI has a Disable all control behind a confirmation; there is no agent tool. | none |
| `flowdown.dispatch_channel_event` | Synthetic inbound for testing. Fans out to both dispatchers, the trigger subscriptions and the open waits, so the artefact sees what real inbound produces. | `message` |

## Approvals and readiness

Two different approvals meet on this surface, and neither is the assistant's to give.

A provider is approved before it can go live. `flow.providers.approval` returns the checks; `flow.providers.setState` recomputes them and refuses `active` while any check blocks. An external ingress trigger is approved separately, at activation: `flowdown.triggers.setState` and `flow_triggers_set_state` require a report id from `flowdown_check_readiness` at `phase=activation` plus an ingress contract covering the subscription, verified fresh against the current source hash, build id and flow path.

Inside a run, a human approval is an ask. The artefact calls `rt.ask_human` and suspends; the ask completes only on a real inbound on the resolved conversation, a cancellation, or a timeout: five minutes of silence by default (`idleTimeoutMs`, where 0 turns the idle timer off) or the hard deadline, 24 hours by default. No model stands in for the person. `flow.runtime.asks.list` is the read side, and `flow_response` is the door for an agent or a webhook target that was asked and has the answer.

## Diagnostics

| Method | What it does | Key parameters |
| --- | --- | --- |
| `flow.runtime.doctor` | Runtime health for a caller: the CLI commands and runtime methods it knows about, the tool descriptors it exposes, and whether a named run exists. | `runId` |
| `flow.runtime.capabilities` | The feature-availability snapshot. One entry today, `webhooks`, which reports unavailable with a reason when `PLAYER_ONE_PUBLIC_URL` is unset or when `hooks.enabled` is false (`runtime/src/flowdown/runtime/capabilities.ts`). | none |
| `flow.conversation-locks.list` | Every held conversation lock. | none |
| `flow.conversation-locks.clear` | Force-release locks by run, by conversation, or all of them, and unbind the paired session so the agent can take the chat back. | `runId`, or `channel` with `conversationId` and `accountId`, `reason` |
| `flowdown.lint` | Structural lint over a path. This method runs Pass 1 only and returns its JSON; the semantic pass belongs to the `flowdown_lint` tool. | `path`, `workspaceId`, `projectId`, `flowsDir` |
| `flowdown.checkCapabilities` | The capability check as a method. | `path`, `workspaceId`, `available` |

The UI read surface lives in `runtime/src/flowdown/rpc.ts`: `flowdown.getRun`, `flowdown.getRunEvents`, `flowdown.getRunTree`, `flowdown.listRuns`, `flowdown.cancelRun` for run introspection, and `flowdown.listFlows`, `flowdown.resolveFlow`, `flowdown.invalidateFlowIndex` for mapping a flow name to a file. Two names in that file are deliberate refusals: `flowdown.startRun` and `flowdown.respondToWait` are the v1 interpreter's entry points, kept as stubs answering `flowdown_v1_disabled` so an older UI bundle gets a sentence instead of a missing-method error.

## The artefact bridge

A compiled artefact is a separate operating system process. It reaches Player One through one HTTP server inside the runtime process, `runtime/src/flowdown/runtime/local-bridge.ts`, bound to `127.0.0.1` on an ephemeral port. There is one bridge per process, its server, handler map and refusal record all held on a single global slot, so a second module graph cannot start a second server on a second port and hand the artefact an endpoint with no handlers.

Every request is a POST of `{method, params}`. Authentication is the run's short-lived capability grant, sent as the `x-flowdown-grant` header or as `params.capabilityGrant`; the bridge checks the grant exists, has not expired, allows that method and matches `params.runId`. A grant carries limits as well as permissions: 100 agent calls, 60 runtime minutes, 200,000 prompt characters and a 1 MB result ceiling by default (`runtime/src/flowdown/runtime/grants.ts`). On `flow.runtime.callAgent`, operator-made runs admit `passthrough`, the agent the run belongs to and each agent the build's sealed `FLOW.md` declares as `agent:<id>` under `## Requires` (written onto the accepted artefact as `runtimeAgents`), while restricted runs admit `passthrough` and those declared agents only. On `flow.runtime.askAgent`, restricted runs enforce the declared-agent allowlist along with the call and prompt limits, while operator-made runs allow asking agents without the restricted-run allowlist check. A refused agent call is recorded on the run as `runtime_grant_refused`, and acceptance reports that refusal rather than the exit code it caused.

`callAgent` and `askAgent` both count towards the agent-call and prompt limits. An ask on an operator-made run is never refused at a limit: it goes ahead, and the run's record gets one warning per limit each time the run starts or resumes. Those asks do not use up `callAgent`'s allowance. A restricted run (made or started by anyone else) is refused at the limit for both.

The bridge answers 404 for an unknown method, 403 for a method or agent the grant does not allow, 429 or 413 at a limit, 422 for a permanent caller-input error such as a target chat that does not exist, and 500 for a genuine fault. A 4xx is recorded against the run so the healing sweep can see it was a refusal and not spend minutes concluding what the 422 already said.

### What the artefact is given

| Variable | What it carries |
| --- | --- |
| `PLAYER_ONE_RUN_ID`, `PLAYER_ONE_WORKSPACE_ID`, `PLAYER_ONE_FLOW_NAME`, `PLAYER_ONE_AGENT_ID` | run identity |
| `PLAYER_ONE_INVOCATION_REASON` | `trigger` on the first spawn, `resume` on every later one |
| `PLAYER_ONE_FLOW_INPUT_JSON` | the start envelope. Past a size threshold the runtime writes it to a file under the app data directory and sets `PLAYER_ONE_FLOW_INPUT_PATH` instead, which the SDK reads transparently |
| `PLAYER_ONE_RESUME_EVENT_JSON` | the matched event, on a resume, with `PLAYER_ONE_RESUME_EVENT_PATH` as the same file fallback |
| `FLOWDOWN_RUNTIME_ENDPOINT` | the bridge URL |
| `FLOWDOWN_CAPABILITY_GRANT` | the run grant |
| `FLOWDOWN_RUNTIME_TRANSPORT`, `FLOWDOWN_CLI_PATH` | how to reach the bridge, and where the CLI is |
| `FLOWDOWN_APP_DATA_DIR` | cross-run scratch storage for this flow |
| `FLOWDOWN_FLOW_CONFIG_PATH` | the flow's config file, when it has one |
| `FLOWDOWN_TEST_MODE`, `FLOWDOWN_ACCEPTANCE_SMOKE`, `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS` | set during acceptance, so questions to people and channel messages are not sent |

### The verbs

The SDK is `runtime/assets/flowdown/runtime/js/flowdown-runtime.mjs`, imported as the bare specifier `flowdown-runtime`. The build copies it into the flow's `node_modules/flowdown-runtime` rather than linking a shared one, so an accepted build keeps running against exactly the runtime it was smoke-tested with until the flow is recompiled. The SDK's own method names are camel case; the snake case names are aliases so a template reads the same in any language. Both forms work.

| SDK | CLI | Runtime method | What it does |
| --- | --- | --- | --- |
| `rt.askAgent` / `ask_agent` | `flowdown ask-agent` | `flow.runtime.askAgent` | Fire a model call. Returns `{correlationId}`. It has no idle timer and ends only at its hard deadline, five minutes by default. |
| `rt.askHuman` / `ask_human` | `flowdown ask-human` | `flow.runtime.askHuman` | Ask a person. Returns `{correlationId}`. |
| `rt.askFlow` / `ask_flow` | `flowdown ask-flow` | `flow.runtime.askFlow` | Run a child flow, resolving when it terminates. Returns `{correlationId}`. It has no idle timer and ends only at its hard deadline, 24 hours by default. |
| `rt.notifyHuman` / `notify_human` | `flowdown notify-human` | `flow.runtime.notifyHuman` | One-way push. No correlation id; returns `{delivered: [{channel, ok}]}`. |
| `rt.awaitMatch` / `rt.await` | `flowdown await` | `flow.runtime.awaitRegister` | Register a wait on an `EventMatcher`, then exit 0. The only way to wait. |
| `rt.asksList` / `asks_list` | `flowdown asks-list` | `flow.runtime.asks.list` | Read the open asks for a run. |
| `rt.touch` / `rt.extend` | `flowdown touch` / `extend` | `flow.runtime.touch` / `.extend` | Reset the idle deadline of an ask that has an idle timer (on one without, a touch only records activity), or push the hard deadline, by up to 24 hours a call and seven days in all. Mediator-side: only the session bound to the ask may call them. |
| `rt.state.get` / `.set` / `.delete` | `flowdown state-get` / `state-set` / `state-delete` | `flow.runtime.state.get` / `.set` / `.delete` | Per-run key and value store, gone once the run saves its result. Keys beginning `__rt.` are reserved for compiler-emitted cursors. |
| `rt.log`, `rt.debug`, `rt.info`, `rt.warn`, `rt.error` | `flowdown log` | `flow.runtime.log` | Append a log entry. |
| `rt.updateStatus` / `rt.status` | `flowdown status` | `flow.runtime.updateStatus` | Set the operator-facing status line. |
| `rt.setProgress` / `rt.progress` | `flowdown progress` | `flow.runtime.setProgress` | Report batch progress. |
| `rt.emitEvent` / `rt.event` | `flowdown event` | `flow.runtime.emitEvent` | Emit a typed run event. |
| `rt.saveResult` / `rt.result` | `flowdown result` | `flow.runtime.saveResult` | Save the final result. Terminal: call it once, then exit 0. |
| `rt.heartbeat`, `rt.shouldStop`, `rt.throwIfStopRequested` | `flowdown heartbeat` | `flow.runtime.heartbeat` | Check whether a stop was requested. Within one invocation only. |
| `rt.callAgent`, `rt.callAgentText`, `rt.callAgentJson` | `flowdown call-agent` | `flow.runtime.callAgent` | Blocking model call with optional JSON Schema and validation retries. |
| `rt.resolveSkills` | `flowdown skills-resolve` | `flow.runtime.skills.resolve` | Resolve skill names to their bodies for a prompt. |
| `rt.listTools`, `rt.describeTool`, `rt.probeTool`, `rt.callTool` | `flowdown tool` | `flow.runtime.tools.list` / `.describe` / `.probe` / `.call` | The three runtime tool descriptors: `channel_send`, `operator_notify`, `operator_ask`. |
| `rt.contacts.find` / `.get` / `.primary` / `.findByAddress` | `flowdown contacts-find` / `contacts-get` / `contacts-primary` / `contacts-find-by-address` | `flow.runtime.contacts.find` / `.get` / `.primary` / `.findByAddress` | Read the contacts directory. Read-only for artefacts; `find` pages, and `all: true` fetches every match rather than truncating at the cap. |
| `rt.credentials` (also `rt.vault`) `.list` / `.request` / `.use` / `.release` | `flowdown rpc flow.runtime.credentials.request` | `flow.runtime.credentials.request` / `.use` / `.release` | Make an authenticated outbound call through an opaque broker binding. `list` is local, reading the binding names and expiry times the runtime passed in the environment; the other three are calls. An artefact never reads a secret from a file or an environment variable. |
| `rt.webhook.register` / `.revoke` | `flowdown rpc webhook.register` | `webhook.register` / `webhook.revoke` | Mint a callback URL for a correlation id and revoke it. |

`flow.runtime.injectIntoSession` has no SDK helper; reach it with `rt.call("flow.runtime.injectIntoSession", ...)`. The message lands as the flow's, never as the operator's words: the agent reads it under `[flow "<name>", not the operator]` and the chat draws it under `Flow: <name>`, from provenance the runtime writes (`internal_system` from the `flow` channel), and the turn keeps the chat's own authority. `flow.runtime.media.read` is not registered at all: there is no media module in the runtime directory, so a compiler should not emit `rt.media.read` and a flow needing attachments uses the channel plugin's own media surface.

The two webhook verbs are registered on the bridge but are not in the default run grant, whose allowed list covers the `flow.runtime.*` verbs above and no `webhook.*` entry (`DEFAULT_ALLOWED_METHODS` in `runtime/src/flowdown/runtime/grants.ts`). An artefact calling `rt.webhook.register` through the bridge is therefore answered 403 unless its run was started with an explicit `allowedMethods` list, and no caller in the runtime passes one. The same two verbs work from the operator side over the method surface.

### The exit contract

The artefact never signals "suspended" with a code. The runtime infers the outcome from what is open when the process exits.

| Exit code | Open waits | Result saved | Outcome                                              |
| --------- | ---------- | ------------ | ---------------------------------------------------- |
| 0         | yes        | either       | suspended, and the dispatcher respawns it on a match |
| 0         | no         | yes          | completed with a result                              |
| 0         | no         | no           | completed with nothing to do                         |
| non-zero  | either     | either       | failed, and healing analysis may run                 |

Resume delivery is at least once, so an artefact must be idempotent about the events it sees. An ask can settle before its parent has registered the wait for it, since the wait can be registered only after the ask call returns. Since 0.3.275 (#891) that outcome is not dropped: the dispatcher keeps the first such event on the ask's row (`retainedEvent` in `pending_asks`, `runtime/src/flowdown/runtime/pending-asks.ts`), and `flow.runtime.awaitRegister` takes it when the wait is created and replays it to that wait once, recording `settledBeforeWait` on the run's trail. Nothing is held in memory between invocations: per-run state lives in `rt.state.*` and anything longer-lived under `FLOWDOWN_APP_DATA_DIR`.

## The flowdown CLI

`runtime/assets/flowdown/runtime/cli/flowdown.mjs` is the language-neutral form of the same verbs, for an artefact that is not JavaScript and for debugging one that is. No package manifest installs it as a command on the path. The runtime sets `FLOWDOWN_CLI_PATH` on every spawn and falls back to an ordered ladder of candidate locations when the variable is unset or points at nothing, so an artefact should invoke `node $FLOWDOWN_CLI_PATH`. Success goes to stdout as JSON; diagnostics and errors go to stderr.

`flowdown commands` prints the catalogue. Four commands need no runtime at all and are safe from any developer shell or an agent's `exec`.

| Command | What it does |
| --- | --- |
| `flowdown lint <FLOW.md>` | Pure static lint: parser, Pass 1 and formatting. No transport, no environment variables. |
| `flowdown bindings check --requirements-file F --bindings-file F` | Validate a bindings file against `binding-requirements.json`. `--bindings-json` takes the object inline instead. |
| `flowdown commands` | Print the local command catalogue. |
| `flowdown doctor [--runtime]` | Local CLI health; `--runtime` also probes the bridge. |

The rest speak to the runtime: `rpc`, `log`, `status`, `progress`, `event`, `call-agent`, `skills-resolve`, `tool` (alias `tools`), `result`, `heartbeat`, `ask-agent`, `ask-human`, `ask-flow`, `notify-human`, `asks-list`, `await`, `touch`, `extend`, `state-get`, `state-set`, `state-delete`, `contacts-find`, `contacts-get`, `contacts-primary` and `contacts-find-by-address`. `flowdown rpc <method>` calls any runtime method by name, taking parameters from `--json`, `--json-file` or `--json-stdin`, which is how an artefact reaches a verb with no dedicated command.

Two v3 commands remain for artefacts built before the v4 surface: `operator-notify` and `operator-ask`, both blocking. A v4 compile should emit `notify_human` and the `ask_human` plus `await` pair instead.

The CLI has its own exit codes, separate from the artefact exit contract above.

| Code | Meaning                                     |
| ---- | ------------------------------------------- |
| 0    | success                                     |
| 2    | invalid CLI input, which is an artefact bug |
| 3    | runtime failure                             |
| 4    | agent call timed out                        |
| 5    | the response failed schema validation       |
| 6    | a stop was requested                        |

## Repository scripts

Three scripts under `runtime/assets/flowdown/` run the same libraries outside a running installation, for development. They are run with `npx tsx`, not installed.

| Script | What it does |
| --- | --- |
| `runtime/assets/flowdown/lint.ts` | The linter as a standalone command over a file or a directory. `--structural-only` skips the semantic pass, `--json`, `--quiet` and `--fix` shape the output, `--flows-dir` sets where `RUN FLOW` references resolve, and `--gateway-url` points the semantic pass at a running installation. |
| `runtime/assets/flowdown/check-capabilities.ts` | Verify a flow's required tools, skills and channels against a supplied `--available` list. `--json` for machine output. |
| `runtime/assets/flowdown/dump-visual-graph.ts` | Print the visualiser's graph decomposition for a flow as text or `--json`. A development aid; the UI builds its own graph. |

`runtime/assets/flowdown/runtime/lib/lint-entry.ts` is the bundle entry point that exposes `parseFlow`, `runPass1` and `formatJSON` for the `flowdown lint` command, so linting works in an authoring context with no runtime.

## Related

- [Flowdown overview](README.md)
- [Language reference](language.md)
- [Linter and compiler](compiler.md)
- [Triggers and providers](triggers.md)
- [Tools and tool policy](../runtime/tools.md)
- [Protocol and connection](../runtime/protocol.md)
- [Vault](../subsystems/vault.md)
- [Scheduling and webhooks](../subsystems/scheduling.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Tools and toolsets](../reference/tools.md)
- [Flows](https://docs.1p.dev/parts/flows/)
