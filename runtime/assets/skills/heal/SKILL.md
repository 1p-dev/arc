---
name: heal
description: "Router for anything broken or degraded in Player One. Search or load this for UI, login and connection faults; missing chats or stuck runs; model/provider failures; disk or memory pressure; hosted sites; jobs/workers; Fold/indexing; triggers; companion nodes; runtime crashes; or any unexplained problem. Routes to the hidden specialist skills."
tier: core
tags: [heal, recovery, diagnosis, troubleshooting, repair, broken, debug, routing]
metadata:
  player-one:
    summary: "Router for fixing anything broken, stuck or not working in Player One: UI, login or connection faults, a lost chat or transcript, a stuck reply or vanished run, model or provider errors, quota or outage, vault credential migration, a full disk, memory pressure or OOM kills, a hosted site or port down, failed jobs, project or workspace access, an inbox gone quiet, Engram memory, a failed restore, Fold search or indexing, flow triggers, a paired computer (Sidekick). Picks the narrowest specialist skill, and bug-report when none fits."
---

# Heal

Identify the affected surface, preserve the evidence, and use the narrowest recovery path.

| Area | Load |
| --- | --- |
| First response: UI, login, connection, missing feature, runtime or service | `heal-troubleshooting` |
| Unclear fault or evidence gathering | `heal-scan-evidence` |
| Critical disk space or disk safeguard | `heal-diskspace` |
| Routine storage tidy-up the operator asked for, at any disk level | `storage-cleanup` |
| Memory pressure, repeated OOM kills or Player One's own memory growing | `resource-guard` |
| Protected exec reservation, stuck exec cancellation or process kill that does not settle | `heal-exec-reservation` |
| Chat identity, transcript generations, sidebar or Trash semantics | `heal-chat-history` |
| Lost chat, missing child, orphaned row, missing transcript or archive recovery | `heal-chat-recovery` |
| Stuck reply, vanished run or runtime restart | `active-runs` |
| An email inbox that went quiet, or a mail account reported as `restart-exhausted` | `heal-troubleshooting` |
| Model, provider, credential, quota, cache or outage | `heal-models-providers` |
| Legacy vault entry, ENV/file consumer, credential conversion or migration repair | `heal-vault-migration` |
| Hosted site, process, port or public URL | `heal-hosting` |
| Job, worker, cancellation or duplicate work | `job-debugger` |
| Project membership, Knowledge, project search scope or default agents | `heal-projects` |
| A Workspace or Memory Space that refuses editing, moving or deletion, or reports that manage access is required | `heal-projects` |
| Engram sleep, queue, health check, cooldown or Memory Space consolidation | `heal-engram` |
| A restore refused, stuck, failed or still paused, or channels silent after a restore or a move | `backup-restore` |
| Fold search, indexing or API | `fold-api` |
| Flow trigger or provider | `flow-router` |
| A paired computer (Sidekick) that will not connect, refuses, or lost a permission | `sidekick-router`, then its `sidekick-troubleshoot` |

If the disk safeguard is active, load `heal-diskspace` before inspecting anything. Otherwise, load the closest specialist and gather read-only evidence before changing state. Fix and verify one fault at a time. If no route fits, preserve what you found and use `bug-report`.
