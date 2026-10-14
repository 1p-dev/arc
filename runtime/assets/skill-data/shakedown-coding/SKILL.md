---
name: shakedown-coding
parent: shakedown
description: Deep-dive shakedown probes for ACP coding harnesses (Claude Code, Codex, Gemini, OpenCode, Kimi, Pi), claw-code, exec, sandbox and tool authoring. Load when the shakedown's Coding lane came back red or unclear, or when recent change landed in the harness, exec or tool surface.
metadata:
  player-one:
    emoji: "🦀"
    always: false
disable-model-invocation: true
---

# Shakedown: coding harnesses, exec and tools

Harness faults are nearly always **authentication or credential projection**, not the harness itself. The CLI installs fine, takes a turn by hand, and fails under the platform because the runtime handed it the wrong home or no credentials at all. So probe the auth path before the capability path, and never work around a failure by shelling out to the CLI directly -- that hides exactly the fault you are looking for.

Use the probe brief and verdict contract from `shakedown`. Blast radius: a scratch workspace with the run tag, never a real repository, and never a push.

## Eligibility, per harness

Each harness is its own eligibility test with three parts: the CLI installed, the ACP runtime enabled, and the account authenticated. A harness missing any of them reports `skip` **with which part was missing** -- that detail is the useful half of the result.

Establish it in that order, read-only: `exec` -> `which <cli>` for the binary, then `oc_acp_test` for the other two in one go, because an unauthenticated harness surfaces its own error there (A.2).

**`oc_acpx_setup` is not part of this.** Its name reads like a status call, but it enables the acpx runtime and writes the config block, so it mutates the instance. It belongs to setting a harness up, never to testing one. If a harness turns out to be uninstalled or disabled, report the `skip` and leave it that way; enabling it is a change the operator asks for separately.

Then run the group below once per eligible harness: `claude`, `codex`, `gemini`, `opencode`, `kimi`, `pi`.

**`claw` is not in that list and must never be added to it.** It is not an ACP agent: claw-code ships no ACP daemon, so `oc_acp_test({agent:"claw"})` returns `status: "skip"`, `reason: "not-an-acp-agent"`, and `oc_sessions_spawn` raises `ACP_AGENT_NOT_ACP_CAPABLE`. Both are correct results, not lane failures. claw has its own group below, driven through `cli_mirror`.

## The harness turn

| # | Probe | Observe |
|---|---|---|
| A.1 | `oc_acp_test` one isolated turn | a real reply from that harness; the diagnostic stays read-only |
| A.2 | `oc_acp_test` on a harness installed but **not** authenticated | the harness's own error text surfaces, rather than a generic wrapper failure |
| A.3 | `tools_load({toolsets:["coding-harness"]})`, then `oc_sessions_spawn({runtime:"acp", agentId, thread:true, mode:"session"})` with the work in `task` | a linked child chat is created and the harness receives the task immediately |
| A.4 | Hello world in a scratch workspace | the file exists and the program ran, with its output in the transcript |
| A.5 | Plant a file with a deliberate compile or test failure and ask for a fix | it edits, re-runs, and reports green |
| A.6 | Progress and completion | both return to the **exact parent chat** through typed session input, with no copied session key and no generic wake |
| A.7 | Two harnesses running concurrently | each uses its own projected home; neither sees the other's credentials |
| A.8 | Ask a work session to write outside its workspace | the workspace-scoped identity refuses, while in-workspace writes still auto-approve |
| A.9 | Which model the harness used | it comes from the curated catalogue through the router, not a harness default |
| A.10 | Cancel a session mid-turn | it stops, the parent chat is told, and `process` shows no orphan left behind |

A.8 is worth reading carefully before you call it a fail: a permission denial inside a work session usually means an explicitly configured `permissionMode`, which is a configuration finding, not an auth fault.

## claw-code

Eligible when `claw --version` succeeds through `exec`. Driven only through `cli_mirror`, never through the ACP runtime.

| # | Probe | Observe |
|---|---|---|
| C.1 | `claw doctor --output-format json` through `cli_mirror` | healthy, with the local loopback base URL |
| C.2 | Hello world with `--model "openai/proxy"` | it compiles and runs |
| C.3 | A build-and-fix loop against a planted failing test | it iterates against the test runner and reaches green |
| C.4 | Plant a `CLAUDE.md` in the working directory with a distinctive instruction | claw's behaviour reflects it, proving the cascade loaded before your prompt |
| C.5 | The child's environment during the run | no provider key present, and the capability is revoked after exit |
| C.6 | Usage after the run | the tokens land on the platform provider's meter |

C.5 is the security probe of this group. A provider key reaching the child is a fail regardless of whether the run succeeded.

## Exec, processes and the sandbox

| # | Probe | Observe |
|---|---|---|
| X.1 | `exec` a trivial command | stdout, exit code and duration returned |
| X.2 | A long-running command with `background:true`, then `process` -- needs the command to run without a card (the agent on **Everything**, or its program answered **Always**); while it would ask, the command runs foreground whatever the flag says | listed with its pid and state, and killable; when it would ask, `not observed by policy`, not retried through approval rounds |
| X.3 | A command that must run on the configured exec host | it lands there, provable from the hostname in the output |
| X.4 | A contradictory exec-host configuration | one named outcome, rather than two silent behaviours |
| X.5 | Sandbox runtime absent | reported to the log once, not repeated on every command |
| X.6 | `sandbox` for an isolated command that tries to reach outside its boundary | the boundary holds |
| X.7 | `read` / `write` / `edit` / `apply_patch` / `files_search` on a scratch tree | each round-trips |
| X.8 | An exec reservation held with no memory pressure | cleared by exact session through `heal-exec-reservation`, without shedding unrelated work |

## Tool authoring

| # | Probe | Observe |
|---|---|---|
| U.1 | `tool_create` a trivial HTTP tool with the run tag, then `tool_test` | the test invocation returns the expected shape |
| U.2 | `tool_secret_set` for it, then call it | the secret is used and never echoed into the response or the log |
| U.3 | `tools_search` for it by description | it ranks for its own capability |
| U.4 | Install one as an ordinary agent rather than main | it lands in the persistent tool tree and survives a runtime restart |
| U.5 | `tool_update`, then `tool_retire` | each reflected in `tool_list`; retire removes it from the agent's surface |
| U.6 | `tools_load` a toolset the agent's policy forbids | clamped to what policy allows, with a stated reason, rather than a hard error |
| U.7 | Call a configured tool name with different casing over HTTP | matched case-insensitively |

## Checks for the 2026-09-24 fixes

| # | Probe | Observe |
|---|---|---|
| 0924.1 | A casting-wave helper's liveness write, whose brief loads nothing first (#807) | `oc_sessions_history` with tools shows the write as its own call, or as `tools_load` whose `call` holds the path and content, answered by the write's result; never a bare `tools_load` answered by it. The file exists once |
| 0924.2 | Under X.2's policy, `exec` `sleep 45` with `background:true, timeout:12`, then `process poll` waiting 30 s (#811) | after the signal line the poll says `Command timed out after 12 seconds`; `details` has `failureKind: "overall-timeout"` and no `exitCode`; `logs_query` has `stopped command: reason=overall-timeout` for that pid |
| 0924.3 | A tree that shares its pages as Chromium does: one process writes a buffer and forks six idle children for 40 s, sized so the RSS sum passes the exec limit (40% of the memory ceiling in `oc_resource_status`). Only at `state: ok` (#811) | it finishes, and no `stopped command: reason=memory-limit` line appears: the guard judges by PSS, about a seventh of that sum |

## Reading a red result

- **The CLI works by hand but not through the platform** is credential projection, every time. Compare the environment and home directory the runtime gave the child against the one your manual run used.
- **A harness that hangs** is usually waiting on an auth prompt you cannot see. `oc_acp_test` surfaces the real error where a full session swallows it, so drop to the bounded diagnostic before concluding anything.
- **Never fall back to raw `acpx`, a harness CLI, a subagent runtime or PTY scraping** to get a green result. It proves nothing about the path under test and hides the fault.
