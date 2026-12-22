---
created: 2026-05-11
updated: 2026-05-11
---
# Coordinator Run Completion Tool Visibility

Coordinators can only follow lifecycle instructions when the required schemas are actually attached to the turn. A coordinator once had all tasks done but left the run active because `run_complete` was promised in prompt text while absent from `ROLE_TOOL_FORCE_DEFAULTS.coordinator`.

## Rule

Coordinator force-loaded tools must match the coordinator workflow contract. If the prompt says the coordinator should use a lifecycle, workspace, retry, escalation, or notification tool every run, that tool belongs in the coordinator kernel rather than only in a discoverable toolset.

The minimum coordinator kernel includes task lifecycle, workspace plan reads/writes, `job_status`, `task_link_session`, `task_retry`, `run_complete`, `job_close`, `operator_ask`, and `operator_notify`.

## Recovery Smell

If a job has all tasks terminal but the run remains active, inspect the coordinator prompt capture before debugging the registry. Missing schemas are more likely than missing code when tiered tool visibility is active.

## History

- 2026-05-11: Captured after a completed task set did not close its run because `run_complete` was not force-loaded.
