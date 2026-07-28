---
name: flowdown-compiler-preflight
description: Mandatory pre-flight checks the Flowdown Node compile worker must run before calling flow_build. Hard gates cover static helper scans, catalogue connections or ready direct broker bindings, credential-safety lint and real-helper dry-runs. Load alongside flowdown-compiler-node when compiling any flow.
color: indigo
emoji: "✅"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "✅"
---

# Flowdown Compiler — Pre-flight checks before `flow_build`

**These are mandatory.** The smoke gate alone is not enough — smoke
uses fixtures and short-circuit helpers that bypass the real runtime
path. The class of bug it misses: smoke says "the artifact starts,
branches correctly, ends cleanly with fixture inputs" — production
says "the artifact spawns a binary that doesn't exist / reads env
vars that aren't set / shells out to a host-specific path". Build
acceptance must prove the artifact's real runtime dependencies
resolve on the target host, not just that the happy-path branches
reach `rt.result`.

Run every check below BEFORE calling `flow_build`. Any failure stops
the build: return the gap to the build chat in plain English with the
specific missing dependency and which step/script needs it.

## Check 1 — Static helper-script scan (use `flowdown_scan_scripts`)

Call the **`flowdown_scan_scripts`** tool with the flow path. It
walks the sibling `scripts/` directory (and any other dirs you pass
in `extraScriptDirs`), reads each `.sh`/`.py`/`.js`/`.mjs`/`.ts`
file, and returns structured findings for these patterns:

| Pattern | Severity | Why |
|---|---|---|
| Hardcoded user-home paths: `/home/<user>/`, `/Users/<user>/`, `/root/`, `/var/lib/<service>/` | error | Baked in from another host (e.g. `/home/node/` from a container, `/home/operator/` from mai). Scripts must use `$HOME` or resolve at runtime. |
| External-skill references: `~/.openclaw/skills/<name>/...`, `$HOME/.openclaw/skills/<name>/...` | error | Hidden dependency on a workspace-installed skill. Either install `<name>` on the deploy host OR rewrite the script to call the underlying API directly. The finding identifies which skill. |
| Bare binary calls from the blocklist (`zd`, etc.) | error | Binary not on default PATH; ships with a workspace-installed skill. Same fix as above. |
| Hardcoded absolute paths under `/opt/...` or `/usr/local/...` | warning | May not exist on every deploy host. Probe with `command -v` or rely on PATH. |

Call shape:
```jsonc
flowdown_scan_scripts({
  flowPath: "/abs/path/to/flows/<flow-name>/FLOW.md",   // or the dir
  extraScriptDirs: []                                    // optional
})
```

Returns `{ scriptsScanned, errorCount, warningCount, passed, findings }`.
If `passed === false` (any error-severity finding), the build is
blocked. Report each finding's `script:line` + `kind` + `suggestion`
to the build chat with concrete fix-up options. Warning-only
findings don't block but should be surfaced.

Why a tool, not LLM regex: deterministic, faster, doesn't burn LLM
tokens on text scanning, can't be skipped by accident. The worker's
job is to interpret the findings and decide on rewrites, not to re-
discover the patterns from scratch. Add new patterns by editing
`plugin/src/tools/flowdown-scan-scripts.ts` rather than each
worker's skill.

Example findings the scanner catches: a helper script calling
`/home/node/.openclaw/skills/zendesk/scripts/zd` would return both a
`hardcoded_user_home` finding (different user on the deploy host)
AND an `external_skill_ref` finding (depends on a workspace-installed
skill that may not be present). Either is a blocking error.

## Check 2 — Connection declarations and credential safety

Every external integration must use one supported form in `manifest.bindings.credentials`:

- A catalogue integration declares `{name,connectionRef,capability,access}`. Verify the stable connection exists, is durably assigned to the flow's agent/project, and the capability/access match the flow. The first run derives its broker binding automatically and never creates another credential approval.
- A long-tail integration without a catalogue adapter declares `{name,bindingId,consumer,purpose}`. Verify the binding exists and its structured HTTP policy covers the exact host, methods and paths the artifact needs.

Prefer the catalogue form whenever an adapter exists. Reject and return to the build chat when the referenced connection is missing, a direct binding is stale, or artifact/helper code reads a credential file, uses a raw key environment variable, interpolates an authentication header, resolves a vault value, or passes `process.env` to a child process. Artifacts use only `rt.credentials.request/use/release`; the broker injects authentication. There is no plaintext fallback.

This gate applies to new or recompiled artefacts. Leave a running legacy flow and its source intact until its consumers have been inventoried and the secure replacement passes the migration workflow.

Do not migrate dormant or lazy integrations during compile. They remain excluded until a live configured consumer needs a binding.

## Check 4 — Real-helper dry-run (`FLOWDOWN_DRY_RUN=1`)

The smoke tape uses `smokeHelper()` fixtures that bypass real script
execution. That hides Checks 1-3. To close the gap, BEFORE
`flow_build`, spawn each `**RUN HELPER**` helper with
`FLOWDOWN_DRY_RUN=1` set. Helper scripts honour this by:

1. Validating non-secret configuration and binding names (without
   exiting on error; return `{"ok": true, "dryRun": true, "checks": [...]}`)
2. Probing all binaries they will spawn (`command -v <bin>` checks)
3. Probing all paths they will read or write
4. NOT making any external API calls, file writes, or destructive
   actions
5. Returning a structured report of what would have happened

If `FLOWDOWN_DRY_RUN=1 ./script.sh` returns `{ok: false}` or exits
non-zero, the build fails. If the script doesn't honour
`FLOWDOWN_DRY_RUN` yet, the worker MUST add the dry-run branch to
the script before accepting.

This is the strongest of the four checks because it actually
exercises the real script with its clean runtime inputs instead of a
fixture. It's also the most invasive — it requires every helper to
have a dry-run branch. For new flows the worker authors, add it
from day one. For migrated flows, add it as part of the migration.

## Contacts pre-flight (when the flow addresses people)

For flows that target humans (`ASK OPERATOR`, named-person sends,
notify the team, draft to customer), the build chat owns the
contacts pre-flight BEFORE the compile job starts:

- Every named contact / contact list the FLOW.md references must
  exist in the directory.
- Operator-led batch additions ("here are the 20 attendees") use
  the **"Batch add" recipe in [[contacts-manage]]** — parse, dedup
  against the chosen list, surface collisions, confirm summary,
  write. Don't add contacts one at a time from a paste-block.
- Cohort lists (event / project / customer / campaign) get their
  own list — see "Recommending a new list" in `contacts-manage`,
  rather than dumping into `list_main`.
- The directive that compiled artifacts MUST address humans via
  `target:{kind:"contact", id}` (no ad-hoc `{name, channel,
  address}` triples) lives in [[flowdown-compiler-contacts]]. The
  worker reads that skill when authoring the artifact.

If a referenced contact / list is missing at compile time, return
to the build chat — same rule as the gates below.

## What to do when a check fails

Same rule as missing contacts / credentials: **stop and return to
the build chat in plain English**. Don't try to silently fix it from
the worker. Examples:

- *"Pre-flight check 1: `fetch-candidates.sh` line 30 calls
  `/home/node/.openclaw/skills/zendesk/scripts/zd` which won't
  resolve on this host. The path looks like it was copied from a
  container. Rewriting the script to use the Zendesk REST API
  directly, OK?"*
- *"Pre-flight check 2: the Zendesk helper reads `process.env.ZENDESK_API_TOKEN`; this artifact needs a catalogue connection reference (or a direct broker binding when no adapter exists) and `rt.credentials`, not ENV or a credential file. Returning it for migration before build."*
- *"Pre-flight check 4: dry-run of `post-draft-note.sh` reports
  missing `jq` binary on the target host. Either install jq or
  rewrite the helper in Node."*
