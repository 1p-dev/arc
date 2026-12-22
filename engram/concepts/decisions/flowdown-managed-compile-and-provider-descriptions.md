# Flowdown Managed Compile And Provider Descriptions

Flowdown no longer exposes direct `flow.compile.*` gateway methods. Compile and recompile work must go through the managed Flowdown compile job path:

1. `work-router` routes Flowdown work to `flow-router`.
2. `flow-router` loads `flowdown-compile`.
3. `flowdown-compile` creates or reuses a compile job and starts a fresh run.
4. The coordinator splits source preflight, compiler build, validation, acceptance, and reporting into separate tasks.
5. The dedicated `flowdown-compiler` agent produces files and evidence only.
6. Validation must pass before the acceptance stage creates the official build.

The old direct compile orchestrator and UI compile/recompile buttons were removed so agents and the UI cannot bypass the job lifecycle.

Provider descriptions now have two distinct layers:

- `description` in `PROVIDER.md` describes the provider capability overall: what it watches and what events it emits. It should not be tied to one flow unless the provider is genuinely single-purpose.
- `configDescription` in `PROVIDER.md`, plus a top-level `description` in the provider JSON config, describes the concrete configured source or source set shown in the Configs UI.

For multi-source providers, each source should also have its own `description`. The Providers UI, approval panel, and Configs UI read these descriptions so operators can understand reusable providers without seeing implementation details.
