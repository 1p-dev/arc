---
name: flowdown-compiler-system
description: Shared Flowdown compiler-system model for agents involved in compiling, validating, accepting, running, or debugging Flowdown builds. Describes the lifecycle, artifact boundaries, config/binding model, runtime surface, and separation of responsibilities.
color: slate
emoji: "🧱"
vibe: The shared mental model for Flowdown's compiler-runtime boundary.
metadata:
  openclaw:
    emoji: "🧱"
disable-model-invocation: true
---

# Flowdown Compiler System

Flowdown source is readable business process text. It is not the executable program.

Lifecycle:

1. author readable `FLOW.md`
2. lint source
3. start a managed compile job
4. coordinator plans separate build, validation, acceptance, and report tasks
5. compiler agent creates a maintainable mini-app
6. validator independently checks the generated output
7. coordinator accepts/registers the verified build
8. runtime starts accepted builds on demand or from approved triggers/providers

## Boundaries

- `FLOW.md` says what the business process does.
- Generated source code says how it runs.
- Bindings connect business phrases to concrete systems.
- Config changes tunable behaviour without recompilation.
- The runtime owns run records, logs, events, stop requests, operator prompts, agent calls, final results, and trigger starts.
- The mini-app owns deterministic mechanics and its own durable app state.

## Mini-App Expectations

Generated artifacts should be real software:

- source files future compilers can inspect and patch
- JSON config and schema
- binding requirements
- mini tests
- compile report
- build manifest
- explicit error handling
- continuous Flowdown logging
- debug mode
- app-owned SQLite or equivalent durable store when cross-run state is needed

LLMs are for judgement: classification, drafting, interpretation, summarisation, review, reasoning. They are not adapters for email, Telegram, files, databases, HTTP APIs, or provider payloads.

Default raw judgement agent: `passthrough`.

## Bindings

Business phrases such as "support inbox", "approved guidance", "Telegram summary", or "review log" become binding slots. Concrete values live outside `FLOW.md`, normally in `flows/<flow-name>/bindings.json` or runtime binding input.

Binding values are strict JSON by default. Properties intended as LLM/agent prompt text must use a property-name prefix:

```json
{
  "maxEmailsPerRun": 50,
  "allowAutomaticReplies": false,
  "llm:summaryPrompt": "Write a concise operator summary."
}
```

Missing required production bindings block acceptance. The coordinator collects missing values through typed `user_prompt` fields, not loose chat.

## Separation Of Duties

- `flowdown-compile` starts or reruns the managed job from the operator chat.
- `flowdown-compile-coordinator` plans and coordinates the compile run.
- `nano-flow-compiler` is force-loaded only on the dedicated compiler agent and routes that agent to the correct compile-stage skill.
- `flowdown-compiler` builds the artifact and evidence.
- `flowdown-compiler-validation` verifies the generated output.
- `flowdown-build-acceptance` performs the mechanical acceptance step after validation.

The same task must not both create and accept the build.
