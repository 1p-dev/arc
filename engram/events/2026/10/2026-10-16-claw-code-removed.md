> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# claw-code removed from Player One (2026-10-16)

The `claw` coding CLI (built from the `rusty-claude-cli` crate of `ultraworkers/claw-code`) is gone from the repository. Operator ruling, 2026-10-16: remove it entirely, and update the skills. Coding work now goes through the inline `coder` agent or an ACP harness (Claude Code, Codex, Gemini, Kimi, OpenCode, Pi), as `coding-router` describes.

"openclaw" / OpenClaw (the upstream the runtime was forked from) is unrelated and untouched.

## What was removed

- **Build and CI.** The `services/claw-code` git submodule and `.gitmodules` (the repository now has no submodules). `.github/workflows/claw-code-build.yml`. The `claw_bin` job, its `needs` entry, the submodule init steps and the `CLAW_SHA` build-arg in `gateway-build.yml`, which now needs only `player_one_vault`. The `ARG CLAW_SHA`, the `claw-bin` named stage and the `COPY --from=claw-bin` / `claw-stream` installs in the root `Dockerfile`, and the matching `.dockerignore` lines. The claw-bin reachability probe in the battery's boot-matrix preflight (it now checks only `vault-bin`).
- **Scripts.** `scripts/install-claw-dev-host.sh` (the bare-metal installer that published `/usr/local/bin/claw`) and `scripts/claw-stream.sh` (the session-JSONL tailing wrapper).
- **Runtime.** The non-ACP harness registry `runtime/src/agents/harness-acp-support.ts`, whose only entry was claw, with its plugin-SDK seam (`runtime/src/plugin-sdk/harness-acp-support.ts`, the entrypoint JSON and the `./plugin-sdk/harness-acp-support` export in `runtime/package.json`). The acpx guard that refused claw with `ACP_AGENT_NOT_ACP_CAPABLE`, that error code itself, its next-step text, its identity-reconcile mapping and the `agent_unavailable` reconcile reason it alone produced (the persisted `lastReason` is a plain string, so old records still read). The `oc_acp_test` `not-an-acp-agent` skip and its `skip()` helper.
- **Skills.** `runtime/assets/skills/claw-code/` deleted and added to `RETIRED_UNIVERSAL` (`runtime/scripts/build-skills-index.mjs`) and the `RETIRED_UNIVERSAL_SKILLS` fallback in `runtime/src/agents/skills/sync.ts`, so the boot prune removes the installed copy from `~/.1p/skills` on every instance. claw mentions removed from `acp-router`, `coding-router`, `claudeish`, `codexish`, `geminish`, `claude-code-setup`, `shakedown`, `shakedown-coding`, `nano-common-router`, `flowdown-compiler-node`, `flowdown-compiler-system` and `flowdown-compile-direct`.
- **UI.** `ClawConsole` is now `CliConsole`: the same carbon console panel, for `cli_mirror` only. The claw line colouring, the "clawcode on <prompt>" header and the `isClawExec` heuristic (an `exec` running `claw-stream` drew the console) are gone. The `cli_mirror` progress label reads "Running CLI". Old transcripts that ran claw through `exec` now render as ordinary exec rows.
- **Docs, dev-skills, planning.** Current docs (`docs/technical/**`, `README.md`, `AGENTS.md`), the build, setup, repo-orientation and router-build-deploy dev-skills, the live documentation manifest and dossier, and the telemetry opt-out concept.

## What was kept on purpose

- **`cli_mirror`** stays: it is a generic CLI mirror, used by the Claude Code and Codex setup skills too. Only its claw comments changed.
- **The `proxy` model** on `/v1/chat/completions` (`openai/proxy`, raw client-tool forwarding) stays. It was built for claw but is a generic OpenAI-compatible mode any CLI with its own tool loop can use. Removing it is a separate decision.
- **Historical records**: `engram/events/`, handoff and dry-run planning docs, and layout snapshots still mention claw. The inbox notes an internal note and an internal note mention `claw-bin` as it was then; that part is superseded.

## Outside the repository (not done here)

- dev-host and staging-host: remove `/usr/local/bin/claw` and `~/.local/bin/claw` that `install-claw-dev-host.sh` installed.
- GHCR: delete the claw-bin package (`:latest` and the short-sha tags) once no rollback candidate needs it. Older runtime images still contain `/usr/local/bin/claw` and `claw-stream`; they keep working until they are rolled off.
- Local checkouts: the main checkout still has the populated `services/claw-code` directory and `.git/modules/claw-code`; after pulling, run `git submodule deinit -f services/claw-code` there and delete `.git/modules/claw-code`.
- Tenant workspaces may hold `.claw/` state directories from past runs. They are inert.

## Current retrieval

- an internal note
- an internal note
