---
created: 2026-03-04
updated: 2026-06-20
---

# Gateway Method vs Standalone Tool Duality

Some plugin operations exist as BOTH a gateway method (registered in `plugin/index.ts` via `registerGatewayMethod`) AND a standalone tool (in `plugin/src/tools/<name>.ts` via `registerTool`). These are independent code paths that share the same logical operation but can diverge when only one is updated.

## Known cases

- **`job_run`**: gateway method in `runtime/src/jobs/rpc-job.ts` + standalone tool in `runtime/src/agents/tools/jobs/job-run.ts`
- **`run_start`**: gateway method in `runtime/src/jobs/rpc-job.ts` + standalone tool in `runtime/src/agents/tools/jobs/run-start.ts`

Both halves are gateway modules now, which removes the package boundary that
made sharing awkward but does NOT by itself collapse the duality: the 30
`job.*` methods are still registered by the plugin (`plugin/index.ts` calls
`registerJobRpcs`), and each pair still has two implementations of the same
operation. Collapsing them onto one service helper is chunk 23's work, when the
boot wiring moves and the methods can become core handlers -- which also means
moving both halves of the advertisement, the source list and the pinned array
in `runtime/src/gateway/server-methods-list.test.ts`, in one series.
- **Job lifecycle actions**: UI gateway RPCs such as `job.close`/`job.delete`
  and LLM tools such as `job_close`/`job_delete` can express the same operator
  intent. Prefer sharing the same registry/service helper so safety and side
  effects do not drift.

## The bug pattern

When updating shared functionality (e.g. where a plan is read from), updating only the gateway method leaves the standalone tool on the old behaviour. Agents that call the tool directly (rather than via the gateway) get stale or missing data.

## Prevention

When modifying any gateway method that has a corresponding standalone tool (or vice versa), always check and update both:
1. The gateway method in `plugin/index.ts`
2. The standalone tool in `plugin/src/tools/`

Search for the operation name across both locations before considering a change complete.

When the operator reports "no sanctioned tool for X", check whether the UI
already calls a gateway RPC for that exact action. If it does, an LLM tool may
only need to wrap the same helper with extra LLM-surface safety checks such as
batching, active-work refusal, and a required audit reason.

## History

- 2026-03-04: Discovered during living plan migration. `readPlanFile` worked in gateway method but plan was null in standalone `job_run` tool because it still called `buildJobSystemPrompt` with 3 args (no plan).
- 2026-06-20: Added job lifecycle RPC/tool drift pattern after `job_delete`
  wrapped the existing delete helper instead of creating a second implementation.
