---
name: shakedown-coding
parent: shakedown
description: Deep-dive shakedown probes for ACP coding harnesses (Claude Code, Codex, Gemini, OpenCode, Kimi), exec, sandbox and tool authoring. Load when the shakedown's Coding lane came back red or unclear, or when recent change landed in the harness, exec or tool surface.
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

Each harness is its own eligibility test with three parts: the CLI installed, the ACP runtime enabled, and an account in its list that can serve it. A harness missing any of them reports `skip` **with which part was missing** -- that detail is the useful half of the result.

Establish it read-only: `exec` -> `which <cli>` for the binary, then `harness_pools` `list` for the harness, which shows each account in its list and where it stands. Every harness runs only through Arc's endpoint, on that list, never on its own login. The ACP runtime shows in the turn itself (A.1): a start that reports the ACP backend unavailable is that part missing.

**`harness_setup` is not part of this.** Its answer reads like a status report, but it turns on the `acp` config block through the config writer, so it mutates the instance. It belongs to setting a harness up, never to testing one. If a harness turns out to be uninstalled or disabled, report the `skip` and leave it that way; enabling it is a change the operator asks for separately.

Then run the group below once per eligible harness: `claude`, `codex`, `opencode`, `kimi`. A harness runs as a harness agent: `claude` and `codex` are on every installation, and for Kimi Code and OpenCode use one made on it, or report `skip` with that reason when there is none. Gemini CLI does not run on Arc until Arc's model endpoint serves Gemini's wire (`gemini-setup`): report it `skip` with that reason.

## The harness turn

| # | Probe | Observe |
|---|---|---|
| A.1 | `teammate` start naming a harness agent on that harness, with a one-line message asking it to reply | a real reply from that harness, through Arc's endpoint |
| A.2 | `teammate` start on a harness whose list holds no account that can serve it | the start fails before the harness runs, naming the list to add an account to; no sign-in of the harness's own is tried |
| A.3 | `teammate` start naming a harness agent on that harness (`claude`, `codex`, or one made on Kimi Code or OpenCode), with the work in `message` | a new chat of that agent opens under yours, starts in its home and receives the work at once; its last message returns to your chat |
| A.4 | Hello world in a scratch workspace | the file exists and the program ran, with its output in the transcript |
| A.5 | Plant a file with a deliberate compile or test failure and ask for a fix | it edits, re-runs, and reports green |
| A.6 | Progress and completion | both return to the **exact parent chat** through typed session input, with no copied session key and no generic wake |
| A.7 | Two harnesses running concurrently | each uses its own projected home; neither sees the other's credentials |
| A.8 | Ask a work session to write outside its workspace | the workspace-scoped identity refuses, while in-workspace writes still auto-approve |
| A.9 | Which model the harness used | it comes from the curated catalogue through the router, not a harness default |
| A.10 | Cancel a session mid-turn | it stops, the parent chat is told, and `process` shows no orphan left behind |
| A.11 | `teammate` start of a harness agent with `folder: "../elsewhere"`, and one naming `harness` or `cwd` | each is refused with a sentence and nothing starts |

A.8 is worth reading carefully before you call it a fail: a permission denial inside a work session usually means an explicitly configured `permissionMode`, which is a configuration finding, not an auth fault.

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

- **The CLI works by hand but not through the platform**: by hand it uses its own login, which Arc never does. Read the harness's list (`harness_pools` `list`) and the start's own error, which names what is missing.
- **A harness that hangs** is usually waiting: for an account's reset (its session reads **Waiting for an account** on Admin › Harnesses, `ui-harnesses`), or on a prompt you cannot see. Read the session's state there before concluding anything.
- **Never fall back to a harness CLI, a subagent runtime or PTY scraping** to get a green result. It proves nothing about the path under test and hides the fault.
