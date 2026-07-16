---
name: heal
description: "Router for the heal-* skill family — knowledge and procedures for recovering a broken or degraded instance. Load when the operator reports something is wrong (chat won't load, history gone, messages vanishing, instance unavailable, Fold not indexing, sessions failing to spawn, gateway crashed but pod looks healthy) or when you encounter an unexpected fault that needs diagnosis. Heal skills live in plugin/skill-data/heal-*/ and are not in the search index — this router is how you find them."
tier: core
tags: [heal, recovery, diagnostic, troubleshooting, debug, routing]
---

# Heal Router

The heal-* family covers diagnosis and recovery for a broken or degraded tenant. Child skills live under `skill-data/heal-*/SKILL.md` inside the state dir (path shown in the "System paths" block of your prompt; k8s tenants: `OPENCLAW_STATE_DIR/skill-data`, bare-metal: `~/.openclaw/skill-data`) after `skills-sync.ts` materialises them. Load them via `skills_load skill="heal-<name>"` -- never read the file directly.

## Order of operations

1. **Low-disk safeguard is the special case.** Load `heal-diskspace` directly. Its first step is an operator gate, so do not run the general evidence scan or inspect files first.
2. **For every other fault, read `heal-scan-evidence` first.** Read-only; it inspects gateway logs, session JSONL, indexes, fold state, and workspace size to identify which fault pattern matches the symptom. It tells you which heal-* skill to load next, with the IDs and paths you need.
3. **Load the relevant knowledge / recovery skill** for the area:
   - **Chat / session / transcript problems** (history missing, messages vanishing, stuck loading, sidebar recents empty while search still finds chats, two URLs showing the same chat) → `heal-chat-history`. Knowledge skill describing the session storage surfaces, display/index surfaces, and common-problems → solution-path table.
   - **Model / provider problems** (retired or removed model still in the picker, `Unknown model: <provider>/<id>`, a just-refreshed or just-connected credential not taking effect, a catalogue/config edit not visible, a provider that won't disconnect, or a whole provider's models failing / "is the LLM down?") → `heal-models-providers`. Knowledge skill describing the model/provider sources of truth, the caches in front of them, the non-destructive `oc_flush_model_caches` flush, and the per-provider status pages for telling an upstream outage apart from a local fault.
   - **Hosting / hosted-site problems** (a permanently-hosted site is down or unreachable, its public link 404s or changed after a restart, or it keeps crashing / won't stay up) → `heal-hosting`. Knowledge skill on the four hosting surfaces (the host_site registry, the autostart/respawn supervisor, the local port, the sidecar URL binding) and how to recover with the host_site tool.
   - **Job / worker orchestration problems** (job says complete while workers still run, stop/cancel did not stop work, duplicate workers, worker lost after gateway restart) → the `job-debugger` skill plus the `job-debug` and `coordinator-control` toolsets, then use `job_status({jobId})` plus `worker_list({jobId, includeTerminal: true})`. Cancel live work with `job_cancel` or `worker_cancel`; never delete sessions as a recovery step.
4. **If no pattern matches**, stop and tell the operator. Don't improvise on an unrecognised fault — surface the evidence and escalate.

Reports made from the web UI often come with page context: site-assist messages carry a location marker, and covered pages have `ui-*` skills describing what the operator is looking at and how that page behaves (see `ui-assistant`, force-loaded on webchat sessions). Load the page's skill alongside the heal skill — it tells you what the operator can see, which live-update behaviour to expect, and where to send them on screen.

## Skill index

| When | Load |
| --- | --- |
| Low-disk safeguard, disk critically full, operator-led disk recovery | `heal-diskspace` |
| First contact with any other reported fault | `heal-scan-evidence` |
| Chat / transcript / session-history issues | `heal-chat-history` |
| Model / provider stale-view issues (wrong/retired model, `Unknown model`, refreshed creds not applied, catalogue edit not showing) | `heal-models-providers` |
| "Is the LLM/provider down?" — a whole provider's models failing (5xx/timeouts); check upstream status before flushing | `heal-models-providers` |
| Hosted site down / public link 404 or changed after a restart / app won't stay up | `heal-hosting` |
| Job / worker orchestration state, duplicate workers, stuck cancellation | `job-debugger` |

(More heal-* skills are added as patterns get formalised — see the open issues in agency-agent-admin for fault classes that don't yet have a knowledge skill.)

## Rules

- **Scan before you mutate.** Recovery skills assume you've identified the right pattern and gathered IDs.
- **Read the knowledge skill before doing anything destructive.** Each skill documents the surfaces it touches and the invariants you must preserve. Skipping leads to partial recoveries that look fixed but break later (e.g. SIGUSR1 reload does not clear the binding cache — use `oc_sessions_reload`; empty `session_index.sessionId` rows are repaired with `oc_session_index_repair`, not raw SQL; both live in the `temp-session-recovery-74` toolset).
- **Preserve evidence.** When recovery moves a file aside (e.g. a post-reset stub), don't delete it during the same incident — keep it as a reversion option until the operator confirms the fix.
- **One fault at a time.** Don't bundle recoveries. Fix, verify, then move on.
