---
name: flowdown-compile-plan
description: Write the single compact `plan.md` compile context for a Flowdown build. A dedicated reasoning worker uses it for complex flows; the coding worker writes the same five-section context itself for simple flows. It resolves only non-obvious design, dependencies, safety and acceptance cases, without eager-loading the compiler skill set or duplicating the plan beside FLOW.md.
color: indigo
emoji: "📋"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "📋"
tier: core
tags: [flowdown, compile, plan, context]
---

# Flowdown compact compile context

Write one canonical `<basePath>/plan.md`. Do not copy it into the flow directory and do not create `plan-details/` unless one unavoidable external schema is too large to summarise.

This skill has two callers:

- A dedicated reasoning worker for a complex flow. Resolve only the non-obvious architectural decisions, write the context, then `task_complete`.
- The coding worker for a simple flow. Write the context directly, then implement it in the same session.

The plan is a compact hand-off, not a tutorial or a second version of `FLOW.md`.

## Inputs

Read, in order:

1. the source `FLOW.md` from the exact path in the brief;
2. sibling `REVIEW.md`, if present, as authoritative amendments;
3. chat-side resolved decisions and the sealed prebuild readiness summary from the job snapshot;
4. the exact recommended reference path from the capability report;
5. existing `compilation-notes.md` only for decisions still valid for the current source hash.

The brief must state that operator pre-flight is complete for the current source hash. Never infer a recipient, roster, account, permission or irreversible business choice. If a foreseeable gap remains, return `preflight_incomplete`; do not turn routine build-chat setup into `job_request_input`. Reserve `blocked_on_operator` for a genuinely new decision that only emerged during technical investigation.

## Load discipline

Start by listing only decisions that materially change architecture, safety, dependencies or acceptance. The sealed source, review, readiness report and recommended reference should normally resolve them without another search.

Do not load the Node compiler, artifact, config, logging and every provider skill. Do not load the architect or a domain compiler skill merely because the source mentions email, a trigger, a contact or a provider. Those contracts are already sealed or belong to the coding worker. Load one focused domain skill only when a genuinely non-obvious planning decision cannot be settled from the supplied inputs.

The planning worker may use read-only discovery tools and workspace reads. Use context search only to answer a named live decision, never to find an alternative reference or collect general background. If the recommended reference path is missing, return `preflight_incomplete`; do not scan other workspaces. Consume the server-verified capability and readiness snapshot without rerunning operator pre-flight. Do not call `flow_build`, start a flow, activate a trigger, register an external webhook or make a production change.

## Required `plan.md` shape

Start with this exact machine-readable preamble. `sourceHash` is the current lowercase SHA-256 of `FLOW.md`. Use `preflight_incomplete` or `blocked_on_operator` when appropriate; compiler dispatch accepts only `ready`.

```yaml
---
sourceHash: <current-flow-source-hash>
status: ready
---
```

Use exactly these five sections, each as a `###` heading, after the preamble. Keep every section focused on decisions the compiler cannot recover mechanically. A simple flow should usually fit on one screen; a complex flow may be longer only where its structure creates real decisions.

### 1. Source and intent

- flow name and absolute source path;
- one-sentence intent;
- applied `REVIEW.md` amendments;
- when status is not `ready`, the exact unresolved item and why it was not discoverable in build chat.

Do not paste the source description verbatim.

### 2. Resolved dependencies and ingress

- connection, binding, contact, list and skill names required by the artifact;
- readiness report ID, `readyForBuild`, `readyForActivation`, and any non-pass check codes;
- whether `flow_build` must use `triggerState: "disabled"`;
- stable external registration IDs where relevant, never secrets or raw provider records.

### 3. Non-default design and safety decisions

Record only choices the compiler could not recover mechanically from the source or chosen reference:

- runtime shape and reference name;
- wait/resume, race, fanout, subflow or compensation decisions;
- external effect ordering and idempotency key;
- direct-entry schema when declared;
- operator-tunable config keys;
- credential and source-scope constraints.

Include a compact obligations table derived directly from the business verbs. It names the required runtime effect and the scenario that proves it; it does not contain placeholder file names, line numbers or checkboxes.

| Business obligation | Required runtime effect | Proved by |
|---|---|---|
| Send the approved digest | `notify_human` after approval | `approved digest is sent once` |

### 4. Acceptance cases

List ordered, concrete cases for `manifest.smokeRuns`. Each case has:

- input or trigger fixture;
- scripted replies where required;
- exact expected successful result code and important side effects;
- an unhappy path for each material branch.

Each case becomes a separate acceptance run. Never place two initial trigger entries in one case. Include real trigger envelope fields for channel fixtures. A completed `ok:false` result is a failure.

Also list the business and scenario tests the worker must run. Do not claim that a synthetic case proves channel or webhook admission.

### 5. Build constraints

- generated files that differ from the chosen reference;
- focused sub-skills the coding worker must load;
- helper scan and dry-run requirements;
- manifest trigger and entry-point requirements;
- activation follow-up when real ingress proof is pending.

Do not include implementation pseudocode, obvious file inventories, copied runtime documentation or a second acceptance-review checklist.

## Completion gate

Before completing:

- the front matter uses the exact keys above and its source hash matches the file read;
- every dependency is resolved, or the status accurately distinguishes `preflight_incomplete` from a genuinely emergent `blocked_on_operator` decision;
- every business obligation has an acceptance or scenario case;
- the selected reference exists and was read;
- external-trigger readiness is represented by the typed report, not “provider active” prose;
- no section contains `TBD`, invented facts, secrets or raw log output;
- `<basePath>/plan.md` was written once and read back successfully.
- the file is a concise decision hand-off with no copied source, typed reports, skill text or runtime documentation.

Return a short task result: status, reference, number of obligations, number of acceptance cases and any blocker. Do not repeat the plan in the task result.
