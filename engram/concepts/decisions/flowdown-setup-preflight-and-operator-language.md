---
source: session
date: 2026-05-05
---

# Flowdown setup preflight and operator language

Flowdown compiled programs should not rediscover the environment on every run.
The compiler/coordinator should decide ahead of time what can be prepared once
and what must remain a runtime check.

The preferred compile pattern is:

- choose concrete tools before coding: existing Player One runtime tools, app-local
  packages, SDKs, or installed host CLIs
- install or declare app-local dependencies where sensible
- verify CLI/package versions and auth state with safe probes
- resolve vault secrets or secret references into local flow bindings/config
- confirm provider samples, runtime tool schemas, API shapes, and database
  migrations before acceptance
- use small deterministic setup helpers or code plugins for mechanical checks
  when code can do the job better than an LLM
- reserve LLM calls for judgement, interpretation, business choices, and design
  decisions

Generated mini-apps should load prepared config, bindings, contracts, and setup
evidence, then revalidate essentials at runtime. They still need robust handling
for missing credentials, expired logins, changed tools, service outages, and bad
input data.

The runtime tool surface now supports local preflight commands:

- `flowdown doctor`
- `flowdown commands`
- `flowdown bindings check`
- `flowdown tool list`
- `flowdown tool describe`
- `flowdown tool probe`
- `flowdown tool <name>`

The first built-in runtime tools are `operator_notify` and `operator_ask`.

Operator-facing language must be plain business language. Flow authors,
compile entry agents, coordinators, compilers, reports, alerts, and binding
questions should explain the business decision first. Avoid showing JSON keys,
runtime methods, provider ids, schemas, grants, payloads, or stack traces unless
the operator explicitly asks for technical detail.

Examples:

- Say "Which inbox should this process check?", not `supportInbox.value`.
- Say "Which Zendesk account should this flow use?", not `zendeskApiKey`.
- Say "The notification route was found and tested.", not
  `flow.runtime.tools.probe passed`.

These decisions are implemented in:

- `flowdown/runtime/cli/flowdown.mjs`
- `flowdown/runtime/js/flowdown-runtime.mjs`
- `plugin/src/flowRuntimeGateway.ts`
- `plugin/src/flowRuntimeGrants.ts`
- `plugin/skills/flowdown/SKILL.md`
- `plugin/skills/flowdown-compile/SKILL.md`
- `plugin/skills/flowdown-compile-coordinator/SKILL.md`
- `plugin/skills/flowdown-compiler/SKILL.md`
- `plugin/skills/flowdown-tools/SKILL.md`
- `plugin/skill-data/flowdown-compiler-system/SKILL.md`
- an internal plan
- an internal plan

The changes were deployed to dev-host before commit `e5ed8be` and then committed as
`e5ed8be Improve Flowdown runtime tool preflight`.
