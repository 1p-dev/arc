---
created: 2026-08-01
updated: 2026-08-21
---

# Managed temporary storage

Gateway-owned disposable files use `/tmp/player-one/managed` on supported Linux deployments. `/tmp/player-one` remains the trusted media root and retains active or user-facing areas such as browser uploads, browser downloads and the gateway log. The maintenance reaper never scans arbitrary `/tmp` or the rest of `/tmp/player-one`.

Normal consumers still remove scratch data in `finally` blocks or their existing short timers. Crash recovery runs once at startup and every 24 hours, deleting only direct managed-root entries whose newest birth, change or modification timestamp is more than seven days old. It refuses a swapped or symlinked final root, unlinks a direct symlink without following it, aggregates per-entry failures, stays silent on success and uses an in-flight guard to prevent overlapping sweeps.

Document conversion, plugin and marketplace staging, media processing, transcription, TTS, CLI images, MCP configuration, image operations, browser MCP scratch, visual-login passwords, update worktrees, backup manifests, Vault snapshots, workspace upload staging, PowerPoint preview, served files and ACP smoke defaults now use this root. Browser upload and download paths remain separate because they are active hand-off surfaces, not abandoned scratch.

Agent-facing PDF, image, video, speech, transcription, Playwright and operations guidance uses a job-specific directory below `/tmp/player-one/managed`. The live Linux acceptance proved a real non-symlink directory with mode `0700`. Full consumer inventory, safety cases and verification are in an internal note. Related nodes: an internal note.

Media surfaces now derive their user guidance from the resolved access policy rather than a literal deployment path. Scratch guidance names only the managed subdirectory the reaper owns. Allowed roots are lazily created at mode `0700`, but existing trees retain their current mode to avoid breaking unknown consumers; a permission-denied stat is unknown rather than absent. The apparently redundant Workspace root remains in the policy because its basename anchors rejection of sibling per-agent Workspace trees. See an internal note.

Persistent hosted-site registry files are not disposable scratch. A successful registry read may be cached, but read/parse faults must surface and retry rather than becoming a cached empty map that can later overwrite durable truth. See [[plugin-state-persistence]] and an internal note.
