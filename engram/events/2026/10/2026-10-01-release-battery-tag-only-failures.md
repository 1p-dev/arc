> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Release battery: failures only a tag run exercises (v0.3.278, v0.3.279)

lane/bkfix7 ({a80}, 2026-10-01).

- The tag battery runs the boot matrix and the runtime-e2e lane (always, sharded six ways: `scripts/ci/battery-matrix.sh`); a dispatch runs the e2e lane only with `with_e2e=yes` and skips the boot matrix with `boot_matrix=no`. No dispatch since 36776310188 (89cb48df2, 2026-09-30 20:58) ran e2e, and that one predates 9bab7523c. So the first runs to exercise the Go live change and the new boot files were the v0.3.278 and v0.3.279 tag batteries.
- boot_matrix `tenant-fresh.census.fresh-tree`: seven top-level entries of a booted Kubernetes tenant were missing from `census-fresh-tree.json`: state `.compile-cache-cleanup-v2.done` (already owned by `.*.done`), `a2a` (already keepTarget), `boot-cpu-record.json`, `catalog`, `inbound-media-note-cutover.json`, and home `exec-approvals.json` (already carried) and `skills-installed.json` (matched `skills-*`). New owners: boot CPU record and model catalogue cache `leave`; the media-note cut-over carried (the restored instance must read back only the rows its source wrote before the source stopped writing the note); the skill sync's record `leave` explicitly. No user-visible impact on the fresh check: it reads entity lists and named stores (site-mounts.json, dynamic-tools, hooks, extensions, a2a_peers, webhook_endpoints and four databases), never the tree at large, so a new tenant was never refused for these files. The boot-matrix check runs without Docker over a synthesised `snapshot-after-boot2.json` (`node scripts/boot-matrix/lib/check.mjs <run> tenant-fresh`).
- runtime-e2e 1/6 `backup-full-restore.e2e` "enables exactly the held items on Go live": `ImportGoLiveResponse.failed` was added by 9bab7523c (2026-09-30, restore fixes round 2); the unit tests and the UI (`restore-state.ts`, `RestoreTab.tsx`) and the backup-restore skill read it; only the e2e still expected `{ enabled: [], restarting: false }`. It now asserts each field, `failed` empty.
- runtime-gateway on v0.3.279: `server.chat.gateway-server-chat.test.ts` "handles chat send and history flows" failed with `ENOTEMPTY ... rmdir /tmp/openclaw-gw-*`. Not the auth-store cleanup: the same race 16c080ddc fixed in the dashboard tests (a chat.send run's tail writes through LIVE config into the next fixture while it is removed), in a test that fix did not cover. It now settles its five runs with `agent.wait` before switching fixtures.

## Current retrieval

- an internal note
