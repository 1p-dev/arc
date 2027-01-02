#!/usr/bin/env node
/**
 * Nothing on a timer, an RPC handler, a broadcast or gateway startup may walk
 * all sessions, transcripts, agents or workspaces without an explicit bound.
 *
 * WHY THIS EXISTS. The 1 Dec 2026 whole-scan audit found 24 runtime paths
 * that walked entire collections on timers, RPCs, broadcasts or startup:
 * per-row accounts-store loads in routing/models/secrets (slice A), full
 * session_index sorts and quadratic folder stats in sidebar SQL (slice C),
 * nonstop locator scans (slice D), per-call target and registry walks in
 * session_group.get (slice E), uncapped recursive workspace walks in flow
 * listing and search indexing (slice F), full disk/engram/skill/session-dir
 * scans (slices G1/G2), uncached agent/app/cron/proxy walks (slice H), and
 * full-store/full-dir boot walks (slice I).
 *
 * This extends the pattern of `scripts/check-turn-path-whole-reads.mjs` to the
 * broader hot-path surface (timers, RPC handlers, broadcasts, startup) and
 * pairs it with a periodic-job registry check so no new background scan can
 * be registered quietly.
 *
 * WHAT IS FORBIDDEN in the hot-path graph unless explicitly allowlisted or
 * marked with `// whole-scan: allowed because <reason>`:
 *
 *   recursive-readdir          `readdir` / `readdirSync` with `{ recursive: true }`.
 *   glob-deep-walk             `glob` / `globSync` / `fastGlob` / `fg` using `**`.
 *   root-readdir               `readdir` / `readdirSync` / `opendir` / `opendirSync`
 *                              of a sessions, agents, workspace, flows, state,
 *                              media, zone, skills or runs root directory.
 *   recursive-or-loop-readdir  `readdir` / `readdirSync` / `opendir` / `opendirSync`
 *                              inside a loop body, iterator callback, or
 *                              self-recursive directory walker.
 *   whole-transcript-read      `SessionManager.open(...)`, or `readFile` /
 *                              `readFileSync` / `readTranscriptFile*` on a
 *                              transcript argument inside a loop.
 *   whole-session-scan         `SessionStore.forEach(...)` or a whole-store
 *                              materializer (`loadSessionStore`, etc.).
 *   unbounded-session-sql      SQL `SELECT ... FROM sessions|session_index|
 *                              session_locator_state` with no `LIMIT`, no
 *                              aggregate, and no point `WHERE` filter.
 *   loop-expensive-load        `ensureAuthProfileStore`, `readDisplayAuthStore`,
 *                              `loadAuthProfileStoreForSecretsRuntime`,
 *                              `loadConfig`, or raw `1p.json` / `configPath`
 *                              reads inside a loop body or iterator callback.
 *
 * And across all production modules under `src/`:
 *
 *   unregistered-periodic-job  `startPeriodicTask(...)` or
 *                              `registerMaintenanceJob(...)` not listed in
 *                              `REGISTERED_PERIODIC_JOBS` with its bound (or
 *                              marked inline with `whole-scan: allowed because`).
 *
 * INLINE MARKER. Put this on the line or in the comment block directly above:
 *
 *   // whole-scan: allowed because <reason and what bounds N>
 *
 * Existing `// turn-path: whole-read allowed because <reason>` markers are
 * also recognized so files guarded by both checks need not repeat themselves.
 * A bare marker with no reason is refused.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Hot-path entry modules: timers, RPC handlers, broadcasts, and startup.
 * Every entry is verified to exist by the guard and its self-test.
 */
export const HOT_PATH_ENTRIES = [
  // Timers and periodic maintenance
  {
    file: "src/gateway/server-maintenance.ts",
    category: "timer",
    why: "gateway keepalive, health/overview refresh and maintenance scheduler wiring",
  },
  {
    file: "src/gateway/maintenance-scheduler.ts",
    category: "timer",
    why: "central scheduler running all registered background maintenance jobs",
  },
  {
    file: "src/gateway/player-one-registrations/flowCronScheduler.ts",
    category: "timer",
    why: "30 s flow-cron-scan timer (audit row #5, slice F)",
  },
  {
    file: "src/events/workspace-sync.ts",
    category: "timer",
    why: "periodic workspace sync poller feeding search/workspace events (audit row #9, slice F)",
  },
  {
    file: "src/engram/coordinator.ts",
    category: "timer",
    why: "60 s memory-space-scan maintenance job (audit row #15, slice G1)",
  },
  {
    file: "src/agents/skills/catalog/wiring.ts",
    category: "timer",
    why: "5 min skill-catalog-sweep maintenance job (audit row #20, slice G1)",
  },
  {
    file: "src/sessions/passthrough-reaper.ts",
    category: "timer",
    why: "10 min passthrough-reaper maintenance job (audit row #22, slice G2)",
  },
  {
    file: "src/cron/service/timer.ts",
    category: "timer",
    why: "cron timer tick and session reaper (audit row #19, slice H)",
  },
  {
    file: "src/flowdown/ingress/channel-provider-reconciler.ts",
    category: "timer",
    why: "60 s channel-provider reconciliation timer (audit row #19, slice H)",
  },
  {
    file: "src/jobs/orchestrator/service.ts",
    category: "timer",
    why: "30 s job-orchestration-sweep and workspace-sync-operations timers (audit row #19, slice H)",
  },
  {
    file: "src/infra/resource-monitor.ts",
    category: "timer",
    why: "periodic resource monitor and disk attribution sampler (audit row #13, slice G1)",
  },
  {
    file: "src/gateway/chat-history-index.ts",
    category: "timer",
    why: "session-locator background loop and orphan reclaim (audit row #4, slice D)",
  },

  // Broadcasts
  {
    file: "src/gateway/server/health-state.ts",
    category: "broadcast",
    why: "gateway health refresh and client broadcast emitter (audit row #16)",
  },
  {
    file: "src/gateway/server/instance-overview-events.ts",
    category: "broadcast",
    why: "instance-overview change notification and broadcast emitter (audit row #1)",
  },
  {
    file: "src/gateway/server-broadcast.ts",
    category: "broadcast",
    why: "shared gateway broadcast dispatcher to connected WS clients",
  },

  // Startup
  {
    file: "src/gateway/server-startup.ts",
    category: "startup",
    why: "gateway boot sequence, lock cleanup and boot sweeps (audit row #17, slice I)",
  },
  {
    file: "src/gateway/boot.ts",
    category: "startup",
    why: "gateway boot orchestration entrypoint",
  },
  {
    file: "src/gateway/boot-jobs.ts",
    category: "startup",
    why: "gateway startup boot-jobs runner",
  },
  {
    file: "src/routing/legacy-dm-link-sweep.ts",
    category: "startup",
    why: "boot-time legacy DM link sweep (audit row #17, slice I)",
  },
  {
    file: "src/sessions/harness-subagent-root-repair.ts",
    category: "startup",
    why: "boot-time harness subagent root repair (audit row #17, slice I)",
  },
  {
    file: "src/sidebar/last-reply-fill.ts",
    category: "startup",
    why: "one-time background fill of the chat list's last replies, started at gateway boot",
  },

  // Hot RPC handlers, proxies, and inbound hooks
  {
    file: "src/gateway/server-methods/sessions.ts",
    category: "rpc",
    why: "sessions.list and session_group.get RPC handlers (audit rows #2, #18, slice E)",
  },
  {
    file: "src/gateway/server-methods/sidebar.ts",
    category: "rpc",
    why: "sidebar.chats.list RPC handler (audit row #6, slice C)",
  },
  {
    file: "src/sidebar/chat-row-rpc.ts",
    category: "rpc",
    why: "sidebar.chats.get RPC handler, asked for a row each time its chat changes",
  },
  {
    file: "src/sidebar/unread-summary-rpc.ts",
    category: "rpc",
    why: "sidebar.chats.unread_summary RPC handler, asked again as chats are read and answered",
  },
  {
    file: "src/gateway/server-methods/session-index.ts",
    category: "rpc",
    why: "session_index.* RPC handlers and project mirror (audit rows #6, #17, slice C)",
  },
  {
    file: "src/gateway/server-methods/routing.ts",
    category: "rpc",
    why: "routing.test RPC handler resolving routes (audit row #3, slice A)",
  },
  {
    file: "src/gateway/server-methods/models.ts",
    category: "rpc",
    why: "models.list and models.get RPC handlers (audit rows #8, #14, slice A)",
  },
  {
    file: "src/gateway/server-methods/model-purposes.ts",
    category: "rpc",
    why: "models.purposes RPC handler (audit row #14, slice A)",
  },
  {
    file: "src/gateway/server-methods/chat.ts",
    category: "rpc",
    why: "chat.send and chat.activity RPC handlers (audit row #3, slice A)",
  },
  {
    file: "src/gateway/server-methods/health.ts",
    category: "rpc",
    why: "health RPC handler (audit rows #1, #16)",
  },
  {
    file: "src/gateway/server-methods/instance-overview.ts",
    category: "rpc",
    why: "instance.overview RPC handler and periodic snapshot builder (audit row #1)",
  },
  {
    file: "src/gateway/server-methods/system-resources.ts",
    category: "rpc",
    why: "system.resources.status polled RPC handler (audit row #7, slice H)",
  },
  {
    file: "src/gateway/server-methods/usage.ts",
    category: "rpc",
    why: "usage.status and sessions.usage RPC handlers (audit rows #14, #23)",
  },
  {
    file: "src/agents/registry/management-rpc.ts",
    category: "rpc",
    why: "agents.profiles RPC handler (audit row #11, slice H)",
  },
  {
    file: "src/apps/rpc.ts",
    category: "rpc",
    why: "apps.placements RPC handler (audit row #12, slice H)",
  },
  {
    file: "src/jobs/rpc-job.ts",
    category: "rpc",
    why: "job.healthCheck polled RPC handler (audit row #19, slice H)",
  },
  {
    file: "src/gateway/protocol-proxy-anthropic-strict.ts",
    category: "rpc",
    why: "strict Anthropic proxy hit on every harness API call (audit row #10, slice H)",
  },
  {
    file: "src/gateway/protocol-proxy-openai.ts",
    category: "rpc",
    why: "OpenAI protocol proxy /v1/models and inference requests (audit row #10, slice H)",
  },
  {
    file: "src/gateway/protocol-proxy-anthropic.ts",
    category: "rpc",
    why: "Anthropic protocol proxy /v1/models and inference requests (audit row #10, slice H)",
  },
  {
    file: "src/gateway/player-one-registrations/flowTriggerRuntime.ts",
    category: "rpc",
    why: "inbound channel flow trigger matcher (audit row #5, slice F)",
  },
  {
    file: "src/flowdown/ingress/inbound-claim.ts",
    category: "rpc",
    why: "inbound channel message claim check (audit row #5, slice F)",
  },
  {
    file: "src/search/search-indexer.ts",
    category: "rpc",
    why: "debounced workspace search indexer triggered by workspace events (audit row #9, slice F)",
  },
  {
    file: "src/secrets/runtime.ts",
    category: "rpc",
    why: "secrets snapshot builder triggered on config writes and boot (audit row #21, slice A)",
  },
  {
    file: "src/cron/run-log.ts",
    category: "rpc",
    why: "cron.runs polled RPC reader (audit row #19, slice H)",
  },
];

/**
 * Modules the graph walk stops BEFORE entering. Each stop is a documented
 * boundary into an explicit on-demand, CLI, plugin-load, or single-invocation
 * subsystem rather than a timer/RPC/broadcast/startup hot path.
 */
export const GRAPH_STOPS = [
  {
    file: "src/agents/player-one-tools.ts",
    why: "agent tool catalogue: tool bodies run only when a model invokes them",
  },
  {
    file: "src/plugins/loader.ts",
    why: "plugin discovery and loading: runs once during plugin initialization, not per request/timer",
  },
  {
    file: "src/plugins/runtime/index.ts",
    why: "plugin runtime export surface pulling in bundled extensions",
  },
  {
    file: "src/gateway/server-methods.ts",
    why: "umbrella RPC dispatch barrel: hot RPC modules are explicit entries above, avoiding rare admin/debug RPCs",
  },
  {
    file: "src/gateway/server-plugins.ts",
    why: "plugin RPC wiring hub reaching the full method barrel and plugin loader",
  },
  {
    file: "src/security/audit.runtime.ts",
    why: "explicit on-demand `1p security audit` command, never run on hot paths",
  },
  {
    file: "src/backup/pack-files.ts",
    why: "explicit on-demand backup archive packer",
  },
  {
    file: "src/instance-transfer/index.ts",
    why: "explicit on-demand instance migration/transfer packaging",
  },
  {
    file: "src/migrations/filesystem-migrations.ts",
    why: "one-shot versioned filesystem migrations gated by done-markers",
  },
  {
    file: "src/commands/sessions-cleanup.ts",
    why: "explicit CLI store maintenance command whose job is whole-store cleanup",
  },
  {
    file: "src/auto-reply/reply/commands-acp/diagnostics.ts",
    why: "explicit operator `/diagnostics` slash command",
  },
  {
    file: "src/auto-reply/reply/commands-export-session.ts",
    why: "explicit on-demand session export command",
  },
  {
    file: "src/auto-reply/reply/session-fork.runtime.ts",
    why: "explicit on-demand session fork action",
  },
  {
    file: "src/gateway/server-methods/observe.ts",
    why: "rare on-demand debug observation RPC (audit row #23)",
  },
  {
    file: "src/agents/forge/apply-pack.ts",
    why: "explicit on-demand Forge pack installation",
  },
  {
    file: "src/agents/forge/pack-source.ts",
    why: "explicit on-demand Forge pack source reader",
  },
  {
    file: "src/infra/cpu-profile-capture.ts",
    why: "explicit on-demand CPU profile capture helper",
  },
  {
    file: "src/agents/sandbox/list-workspace-files.ts",
    why: "explicit on-demand sandbox workspace listing helper",
  },
  {
    file: "src/agents/sandbox/ssh-backend.ts",
    why: "explicit sandbox SSH staging backend",
  },
  {
    file: "src/agents/exec-confirm/glob.ts",
    why: "explicit exec-approval glob matcher for operator-confirmed commands",
  },
  {
    file: "src/agents/exec-confirm/target-facts.ts",
    why: "explicit exec-approval target inspection for confirmed commands",
  },
  {
    file: "src/infra/exec-permission-targets.ts",
    why: "explicit exec-permission target resolution",
  },
  {
    file: "src/infra/exec-process-inspection-detect.ts",
    why: "explicit exec-command process inspection check",
  },
  {
    file: "src/infra/archive-staging.ts",
    why: "explicit archive extraction and staging helper",
  },
  {
    file: "src/plugins/bundle-commands.ts",
    why: "plugin bundle command discovery",
  },
  {
    file: "src/plugins/operator-extensions/bundled.ts",
    why: "boot-time operator extension discovery",
  },
  {
    file: "src/plugins/operator-extensions/load.ts",
    why: "boot-time operator extension loader",
  },
  {
    file: "src/plugins/operator-extensions/skills.ts",
    why: "boot-time operator extension skill discovery",
  },
  {
    file: "src/plugins/operator-extensions/trust.ts",
    why: "boot-time operator extension trust verification",
  },
  {
    file: "src/plugins/signal-cli-install.ts",
    why: "explicit on-demand signal-cli installer",
  },
  {
    file: "src/agents/template-registry.ts",
    why: "bundled agent template discovery on explicit template actions",
  },
  {
    file: "src/ui-cards/recipes/index.ts",
    why: "bundled UI card recipe directory loader",
  },
  {
    file: "src/agents/tools/dynamic/storage.ts",
    why: "dynamic tool storage loader for agent tool execution",
  },
  {
    file: "src/infra/clawhub.ts",
    why: "explicit on-demand ClawHub package install/lookup",
  },
  {
    file: "src/flowdown/builds/artifacts.ts",
    why: "explicit on-demand flow build artifact packaging",
  },
  {
    file: "src/flowdown/builds/registry.ts",
    why: "explicit flow build registry listing",
  },
  {
    file: "src/flowdown/runtime/artifact-runner.ts",
    why: "explicit flow artifact execution runner",
  },
  {
    file: "src/flowdown/store/provider-registry.ts",
    why: "explicit flow provider registry listing",
  },
  {
    file: "src/sessions/model-copy-capture.ts",
    why: "opt-in debug model-copy capture archive helper",
  },
  {
    file: "src/agents/btw.ts",
    why: "explicit on-demand /btw side-question command",
  },
  {
    file: "src/commands/acp-turn-writer.ts",
    why: "explicit CLI ACP turn persistence writer",
  },
  {
    file: "src/commands/agent/failed-turn-persistence.ts",
    why: "explicit CLI failed-turn persistence writer",
  },
];

/**
 * Storage-layer owners whose own implementation defines the session store.
 * Call sites inside them cannot be judged independently of their callers.
 */
export const STORE_OWNERS = [
  { file: "src/config/sessions/store.ts", why: "session store implementation" },
  { file: "src/config/sessions/store-read.ts", why: "read-only session store reader" },
  { file: "src/config/sessions/store-summary.ts", why: "session store summary reader" },
  { file: "src/config/sessions/store-sqlite-readonly.ts", why: "read-only SQLite opener for store-read/summary" },
  { file: "src/config/sessions/session-store.ts", why: "SessionStore class over sessions.db" },
  { file: "src/config/sessions/disk-budget.ts", why: "explicit sessions-dir disk-budget sweep" },
  { file: "src/sessions/session-files.ts", why: "session-file listing and deleted-transcript index surface" },
  { file: "src/config/sessions/sessions-db.ts", why: "low-level SQLite statement layer for sessions.db" },
];

/**
 * Explicit allowlist of legitimate bounded scan sites on main, plus pending
 * whole-scan slice PRs (#740, #741, #742, #747) so the guard passes both on
 * main at 3a942bb87b and after those PRs land.
 *
 * Every entry MUST state `why` it runs and `bound` (the index, counter, cache,
 * done-marker, or hard cap that bounds N). Entries with `pendingPr` are
 * stale-tolerant and can be deleted once their PR lands.
 */
export const ALLOWLISTED_SCAN_SITES = [
  // --- Bounded by mtime/dirty caches or hard caps (slices F, G1) ---
  {
    file: "src/flowdown/list.ts",
    rule: "recursive-or-loop-readdir",
    why: "flow listing walks flows/ trees across workspaces (slice F #719)",
    bound: "per-folder (ino, mtimeMs, ctimeMs) flowsTreeCache skips unchanged directories",
  },
  {
    file: "src/search/search-documents.ts",
    rule: "recursive-or-loop-readdir",
    why: "workspace search document indexing crawl (slice F #719)",
    bound: "incremental watcher dirty paths + stat cap (5,000 files) + mtime cache",
  },
  {
    file: "src/infra/resource-disk.ts",
    rule: "recursive-or-loop-readdir",
    why: "periodic disk attribution sampler for resource monitor (slice G1 #737)",
    bound: "per-directory mtime cache (max 50k dirs) + chunk cap (150k entries / 15 s)",
  },
  {
    file: "src/agents/skills/catalog/scan.ts",
    rule: "root-readdir",
    why: "skill catalog source scan (slice G1 #737)",
    bound: "dirty-source set driven by skill watchers skips clean sources",
  },
  {
    file: "src/agents/skills/catalog/scan.ts",
    rule: "recursive-or-loop-readdir",
    why: "recursive skill subdirectory scan inside dirty source (slice G1 #737)",
    bound: "dirty-source gating + bounded skill tree depth",
  },

  // --- Pending whole-scan slice PRs (stale-tolerant until merged) ---
  {
    file: "src/agents/session-dirs.ts",
    rule: "root-readdir",
    why: "resolves agent directories under stateDir/agents (slice E #740 caches targets)",
    bound: "agent directory count; cached by targets.ts in PR #740",
    pendingPr: "#740",
  },
  {
    file: "src/agents/agent-registry.ts",
    rule: "root-readdir",
    why: "lists agent dirs during registry profile scan (slice H #741)",
    bound: "agent directory count; replaced by stat-validated cache in PR #741",
    pendingPr: "#741",
  },
  {
    file: "src/config/agent-files.ts",
    rule: "root-readdir",
    why: "reads per-agent config files under agentsDir (slice H #741)",
    bound: "agent file count; cached by mtime in PR #741",
    pendingPr: "#741",
  },
  {
    file: "src/cron/run-log.ts",
    rule: "root-readdir",
    why: "lists cron run logs for cron.runs RPC (slice H #741)",
    bound: "cron job count; mtime/tail cache added in PR #741",
    pendingPr: "#741",
  },
  {
    file: "src/sessions/harness-subagent-root-repair.ts",
    rule: "whole-session-scan",
    why: "boot-time one-off repair of harness subagent root links (slice I #742)",
    bound: "gated by done-marker in PR #742 so later boots skip SessionStore.forEach",
    pendingPr: "#742",
  },
  {
    file: "src/gateway/chat-trash-proof.ts",
    rule: "recursive-or-loop-readdir",
    why: "verifies session files on delete/restore (slice G2 #747)",
    bound: "replaced by stat-validated session-dir-inventory-cache in PR #747",
    pendingPr: "#747",
  },
  {
    file: "src/gateway/session-utils.fs.ts",
    rule: "recursive-or-loop-readdir",
    why: "finds sibling transcript files on session delete/archive (slice G2 #747)",
    bound: "replaced by stat-validated session-dir-inventory-cache in PR #747",
    pendingPr: "#747",
  },
  {
    file: "src/infra/session-cost-usage.ts",
    rule: "root-readdir",
    why: "reads session directory for usage discovery (slice G2 #747 / audit row #23)",
    bound: "single-session delete path uses session-dir-inventory-cache in PR #747; usage scan is on-demand",
    pendingPr: "#747",
  },
  {
    file: "src/media/store.ts",
    rule: "root-readdir",
    why: "hourly media retention cleanup lists mediaDir (slice G2 #747)",
    bound: "hourly timer; dir-mtime cache added in PR #747",
    pendingPr: "#747",
  },
  {
    file: "src/media/store.ts",
    rule: "recursive-or-loop-readdir",
    why: "hourly media cleanup recurses media subdirectories (slice G2 #747)",
    bound: "hourly timer; unchanged subdir mtime cache added in PR #747",
    pendingPr: "#747",
  },

  // --- Legitimate bounded / cached / one-shot / on-demand sites ---
  {
    file: "src/gateway/session-archive.fs.ts",
    rule: "recursive-or-loop-readdir",
    why: "archives or cleans a single deleted session's artifacts across explicit candidate dirs",
    bound: "bounded to the 1-2 directories of one deleted session on explicit delete",
  },
  {
    file: "src/cron/session-reaper.ts",
    rule: "whole-session-scan",
    why: "collects live sessionIds only after cron reaper actually pruned expired cron sessions",
    bound: "gated by prunedSessions.size > 0 + sweep interval cooldown + paged SessionStore.forEach",
  },
  {
    file: "src/gateway/server-methods/chat.ts",
    rule: "whole-transcript-read",
    why: "rewrites saved media paths on the user turn when chat.send attaches images",
    bound: "only runs when chat.send saves image attachments on a single target session",
  },
  {
    file: "src/chat-catalog/catalogue-branch.ts",
    rule: "unbounded-session-sql",
    why: "boot-time lineage repair reads slim (sessionKey, leadKey, rootKey, depth) columns only",
    bound: "boot-only repair, no JSON blob read, gated by repair check",
  },
  {
    file: "src/chat-catalog/first-text-search.ts",
    rule: "unbounded-session-sql",
    why: "explicit on-demand chat search RPC over firstText (audit row #23 remaining)",
    bound: "on-demand user search RPC only, never timer/broadcast; tracked in audit remaining list",
  },
  {
    file: "src/chat-catalog/session-index.ts",
    rule: "unbounded-session-sql",
    why: "bulk mark-read and boot project-mirror reconciliation (slice C #723)",
    bound: "mark-read scoped by caller's WHERE filter; project-mirror runs once via done-marker",
  },
  {
    file: "src/agents/skills/sync.ts",
    rule: "root-readdir",
    why: "boot-time skills sync across bundled/managed skill directories",
    bound: "bounded by installed skill count (~tens of skill folders), boot/explicit sync only",
  },
  {
    file: "src/agents/skills/sync.ts",
    rule: "recursive-or-loop-readdir",
    why: "copies or verifies files within each installed skill folder during skills sync",
    bound: "bounded by skill package files during boot/explicit sync",
  },
  {
    file: "src/projects/skills-store.ts",
    rule: "recursive-or-loop-readdir",
    why: "reads a single project's skill library folder on explicit project-skill operations",
    bound: "bounded to one project's skills directory, not all workspaces",
  },
  {
    file: "src/agents/sandbox/chat-upload-cleanup.ts",
    rule: "recursive-or-loop-readdir",
    why: "cleans temporary chat upload directories inside a sandbox container",
    bound: "bounded to ephemeral sandbox upload dirs per chat cleanup",
  },
  {
    file: "src/channels/plugins/whatsapp-auth-presence.ts",
    rule: "recursive-or-loop-readdir",
    why: "checks WhatsApp auth credential files inside one account auth directory",
    bound: "bounded to configured WhatsApp accounts (typically 0-3 dirs)",
  },
  {
    file: "src/infra/resource-cgroup.ts",
    rule: "recursive-or-loop-readdir",
    why: "reads /proc entries for process/cgroup memory sampling",
    bound: "bounded by running OS processes in container namespace on resource sample",
  },
  {
    file: "src/jobs/store/jobs.ts",
    rule: "recursive-or-loop-readdir",
    why: "reads job run artifact directory for explicit job inspection",
    bound: "bounded to a single job's directory on demand",
  },
  {
    file: "src/knowledge/fold-manager.ts",
    rule: "recursive-or-loop-readdir",
    why: "boot/on-demand Fold workspace directory reconciliation",
    bound: "bounded to explicitly configured Fold-linked directories",
  },
  {
    file: "src/knowledge/memory-systems.ts",
    rule: "recursive-or-loop-readdir",
    why: "reads memory-space concept/trash folders on explicit memory management operations",
    bound: "bounded to a single targeted Memory Space on explicit RPC/migration",
  },
  {
    file: "src/plugin-sdk/file-lock.ts",
    rule: "recursive-or-loop-readdir",
    why: "scans a single lock directory during lock-file maintenance",
    bound: "bounded to active lock files in one lock directory",
  },
  {
    file: "src/vault/harness-key-file-holder.ts",
    rule: "recursive-or-loop-readdir",
    why: "inspects vault key-file holder directory for active harness leases",
    bound: "bounded to active harness key lease files",
  },
  {
    file: "src/vault/material-proc-scan.ts",
    rule: "recursive-or-loop-readdir",
    why: "scans /proc/<pid>/fd for open vault material descriptors before sweep",
    bound: "bounded to active PIDs holding vault material during sweep",
  },
  {
    file: "src/vault/material-sweep.ts",
    rule: "recursive-or-loop-readdir",
    why: "periodic sweep of expired vault material directories",
    bound: "bounded to active vault material dirs on sweep interval",
  },
  {
    file: "src/workspaces/files.ts",
    rule: "recursive-or-loop-readdir",
    why: "explicit paginated workspace file-browser and search operations",
    bound: "bounded by explicit page/entry limit and single target workspace",
  },
  {
    file: "src/workspaces/pinned-tree-checked.ts",
    rule: "recursive-or-loop-readdir",
    why: "verifies pinned files inside a single target workspace tree",
    bound: "bounded by pinned file set cap",
  },
  {
    file: "src/agents/auth-profiles/onboard-status.ts",
    rule: "root-readdir",
    why: "discovers legacy per-agent auth-profiles dirs when single-store is off (audit row #24)",
    bound: "skipped when single-store is enabled; bounded by agent dir count",
  },
  {
    file: "src/agents/auth-profiles/symlinks.ts",
    rule: "root-readdir",
    why: "maintains single-store auth-profiles symlinks across agent dirs on auth mutations",
    bound: "runs only on auth-store write/migration, bounded by agent dir count",
  },
  {
    file: "src/agents/registry/trash-agent-data.ts",
    rule: "root-readdir",
    why: "inspects a single deleted agent's state dir when trashing that agent",
    bound: "explicit single-agent delete RPC only",
  },
  {
    file: "src/infra/provider-usage.auth.ts",
    rule: "loop-expensive-load",
    why: "loads secondary per-agent auth stores for usage polling when single-store is off (audit row #24)",
    bound: "single-element loop under single-store; deduped by store path",
  },
  {
    file: "src/agents/agent-profiles/fill.ts",
    rule: "loop-expensive-load",
    why: "lazy-memoized `config ??= loadConfig()` inside profile backfill loop",
    bound: "memoized via `??=` so `loadConfig()` executes at most once per call",
  },
  {
    file: "src/agents/routing/helper-chat.runtime.ts",
    rule: "loop-expensive-load",
    why: "fallback chain in helper-chat passes `ctx.config ?? loadConfig()` per fallback attempt",
    bound: "bounded to short fallback chain (typically 1-3 models) and callers pass `ctx.config`",
  },
];

/**
 * Every `startPeriodicTask` and `registerMaintenanceJob` call in `runtime/src/`.
 * Adding a new periodic job without recording its N and bound here (or marking
 * the call site with `// whole-scan: allowed because <reason>`) fails the guard.
 */
export const REGISTERED_PERIODIC_JOBS = [
  {
    file: "src/agents/auth-profiles/auth-health.ts",
    name: "auth-health-check",
    bound: "checks connected auth profiles from cached auth store (bounded by account count)",
  },
  {
    file: "src/agents/bash-process-registry.ts",
    name: "bash-session-prune",
    bound: "prunes in-memory map of active/finished bash sessions",
  },
  {
    file: "src/agents/session-input/service.ts",
    name: "session-input-receipt-prune",
    bound: "prunes in-memory input receipt map by TTL",
  },
  {
    file: "src/agents/skills/catalog/wiring.ts",
    name: "skill-catalog-sweep",
    bound: "dirty-source set driven by skill watchers skips unchanged sources (slice G1 #737)",
  },
  {
    file: "src/agents/subagent-registry.ts",
    name: "subagent-registry-sweep",
    bound: "sweeps in-memory active subagent runs map",
  },
  {
    file: "src/agents/tools/serve-file.ts",
    name: "SERVED_FILE_CLEANUP_JOB",
    bound: "prunes expired ephemeral served-file entries from in-memory map",
  },
  {
    file: "src/backup/ttl-cleaner.ts",
    name: "backup-ttl-cleaner",
    bound: "indexed TTL query over backup archive rows",
  },
  {
    file: "src/browser/chrome-mcp-sweeper.ts",
    name: "CHROME_MCP_SWEEP_JOB",
    bound: "sweeps active in-memory Chrome MCP browser handles",
  },
  {
    file: "src/catalog/catalogue-refresh.ts",
    name: "model-catalogue-refresh",
    bound: "periodic remote catalogue refresh with ETag/TTL cache",
  },
  {
    file: "src/channels/operator/setup.ts",
    name: "OPERATOR_TIMEOUT_SWEEP_JOB",
    bound: "sweeps active in-memory operator channel setup sessions",
  },
  {
    file: "src/cron/service/timer.ts",
    name: "CRON_SESSION_REAPER_JOB",
    bound: "stat-cached cron store reload (slice H #741) + cooldown-gated reaper",
  },
  {
    file: "src/engram/coordinator.ts",
    name: "MEMORY_SPACE_SCAN_JOB",
    bound: "per-zone directory mtime cache skips unchanged Memory Space trees (slice G1 #737)",
  },
  {
    file: "src/events/workspace-sync.ts",
    name: "workspace-sync-poll",
    bound: "emits events only when workspace state changes; incremental crawl (slice F #719)",
  },
  {
    file: "src/flowdown/ingress/channel-provider-reconciler.ts",
    name: "CHANNEL_PROVIDER_RECONCILE_JOB",
    bound: "stat-cached config check skips no-op reconciles (slice H #741)",
  },
  {
    file: "src/gateway/channel-health-monitor.ts",
    name: "CHANNEL_HEALTH_MONITOR_JOB",
    bound: "probes configured channel accounts (bounded by channel count)",
  },
  {
    file: "src/gateway/model-pricing-cache.ts",
    name: "MODEL_PRICING_REFRESH_JOB",
    bound: "periodic pricing metadata refresh cached in memory",
  },
  {
    file: "src/gateway/player-one-auth-service.ts",
    name: "PLATFORM_SESSION_REFRESH_JOB",
    bound: "refreshes single platform auth session token before expiry",
  },
  {
    file: "src/gateway/player-one-registrations/flowCronScheduler.ts",
    name: "flow-cron-scan",
    bound: "per-folder mtime/inode flowsTreeCache skips unchanged workspaces (slice F #719)",
  },
  {
    file: "src/gateway/server-maintenance.ts",
    name: "gateway-keepalive-broadcast",
    bound: "O(connected WS clients) keepalive tick; health/overview snapshots cached",
  },
  {
    file: "src/hooks/gmail-watcher.ts",
    name: "GMAIL_WATCH_RENEWAL_JOB",
    bound: "renews configured Gmail watch subscriptions (bounded by Gmail accounts)",
  },
  {
    file: "src/jobs/orchestrator/service.ts",
    name: "db-maintenance",
    bound: "periodic SQLite maintenance checkpoint/vacuum",
  },
  {
    file: "src/jobs/orchestrator/service.ts",
    name: "workspace-sync-operations-poll",
    bound: "polls pending workspace sync queue rows with bounded status filter",
  },
  {
    file: "src/jobs/orchestrator/service.ts",
    name: "job-orchestration-sweep",
    bound: "queries active jobs only via status-indexed WHERE clause (slice H #741)",
  },
  {
    file: "src/journal/prune.ts",
    name: "JOURNAL_PRUNE_JOB_NAME",
    bound: "indexed timestamp-bounded DELETE of expired journal entries",
  },
  {
    file: "src/logging/diagnostic.ts",
    name: "diagnostic-heartbeat",
    bound: "O(1) memory/event-loop diagnostic counter emit",
  },
  {
    file: "src/media/server.ts",
    name: "media-host-cleanup",
    bound: "prunes expired ephemeral hosted media entries",
  },
  {
    file: "src/platform/component-versions.ts",
    name: "component-version-check",
    bound: "periodic cached component version check",
  },
  {
    file: "src/run-notice/expiry-job.ts",
    name: "run-notice-expiry",
    bound: "indexed expiry sweep over active run notices",
  },
  {
    file: "src/gateway/stale-wait-sweep.ts",
    name: "stale-wait-sweep",
    bound:
      "two bounded B-tree range seeks on idx_journal_entries_status (waiting/blocked, 4h-7d, LIMIT 200) plus O(1) session lookups per matched wait",
  },
  {
    file: "src/sessions/passthrough-reaper.ts",
    name: "passthrough-reaper",
    bound: "in-place quarantine dir cache skips unchanged session dirs (slice G2 #747)",
  },
  {
    file: "src/sharing/sweep.ts",
    name: "share-expiry",
    bound: "indexed expiry sweep over active share tokens",
  },
  {
    file: "src/updates/update-coordinator.ts",
    name: "UPDATES_MAINTENANCE_JOB_NAME",
    bound:
      "single conditional ETag GET of latest.json (256 KiB cap) plus fixed-count manifest/provider fetches on change; reads only <state>/updates files",
  },
  {
    file: "src/vault/secret-transport.ts",
    name: "vault-secret-sweep",
    bound: "prunes expired in-memory secret transport handles",
  },
];

const ALLOWED_MARKER = /(?:whole-scan:\s*allowed because|turn-path:\s*whole-read allowed because)\s+\S/;

const DIR_READ_CALLS = new Set(["readdir", "readdirSync", "opendir", "opendirSync"]);
const GLOB_CALLS = new Set(["glob", "globSync", "fastGlob", "fg"]);
const READ_FILE_CALLS = new Set(["readFile", "readFileSync", "readTranscriptFile", "readTranscriptFileSync"]);
const WHOLE_STORE_CALLS = new Set([
  "loadSessionStore",
  "loadSessionStoreSummary",
  "readSessionStoreReadOnly",
  "loadCombinedSessionStoreForGateway",
  "importLegacySessionStoreJsonFile",
  "dbReadAllEntries",
]);
const EXPENSIVE_LOOP_LOADS = new Set([
  "ensureAuthProfileStore",
  "readDisplayAuthStore",
  "loadAuthProfileStoreForSecretsRuntime",
  "loadConfig",
]);
const LOOPING_METHODS = new Set(["map", "forEach", "filter", "find", "some", "every", "flatMap", "reduce"]);

const ROOT_DIR_ARG =
  /sessions?dir|agents?dir|agents?root|workspaces?(?:dir|root)|flows?dir|statedir|mediadir|zonedir|skills?dir|runs?dir|rootdir|storepath/i;
const TRANSCRIPT_ARG = /transcript|sessionfile|sessionpath|jsonl/i;
const CONFIG_READ_ARG = /1p\.json|configpath|resolveplayeroneconfigpath|getconfigpath/i;

const SCAN_PREFILTER =
  /readdir|opendir|\bglob(?:Sync)?\b|fastGlob|\bfg\s*\(|\bSessionStore\.forEach\b|loadSessionStore|loadCombinedSessionStoreForGateway|loadSessionStoreSummary|readSessionStoreReadOnly|importLegacySessionStoreJsonFile|dbReadAllEntries|ensureAuthProfileStore|readDisplayAuthStore|loadAuthProfileStoreForSecretsRuntime|\bloadConfig\b|readTranscriptFile|SessionManager\.open|readFile(?:Sync)?\s*\([\s\S]{0,120}?(?:transcript|sessionfile|sessionpath|jsonl)|1p\.json|configPath|resolvePlayerOneConfigPath|\bFROM\s+(?:sessions|session_index|session_locator_state)\b/i;

const PERIODIC_REG_PREFILTER = /\b(startPeriodicTask|registerMaintenanceJob)\s*\(/;

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[\s\S]*?\sfrom\s+["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)/g;

function resolveRelative(fromFile, specifier) {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  }
  candidates.push(`${base}.ts`, base, path.join(base, "index.ts"));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function extractRelativeImports(file, content) {
  const targets = [];
  let match;
  IMPORT_RE.lastIndex = 0;
  while ((match = IMPORT_RE.exec(content)) !== null) {
    const stmt = match[0];
    // Erase `import { type Foo, type Bar } from "./x.js"` which disappears at runtime.
    const named = /\{([^}]*)\}/.exec(stmt);
    if (named && !/^\s*(?:import|export)\s+\w+\s*,/.test(stmt)) {
      const items = named[1]
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((item) => item.startsWith("type "))) {
        continue;
      }
    }
    const specifier = match[1] || match[2];
    const resolved = resolveRelative(file, specifier);
    if (resolved) {
      targets.push(resolved);
    }
  }
  return targets;
}

function calleeName(node) {
  if (ts.isIdentifier(node.expression)) {
    return node.expression.text;
  }
  if (ts.isPropertyAccessExpression(node.expression)) {
    return node.expression.name.text;
  }
  return null;
}

function enclosingFunctionName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) {
    return node.name.text;
  }
  if (ts.isFunctionExpression(node) && node.name) {
    return node.name.text;
  }
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }
  return null;
}

function functionCallsSelf(fnNode, fnName) {
  if (!fnName || !fnNode.body) {
    return false;
  }
  let selfCalled = false;
  const scan = (node) => {
    if (selfCalled) {
      return;
    }
    if (ts.isCallExpression(node) && calleeName(node) === fnName) {
      selfCalled = true;
      return;
    }
    ts.forEachChild(node, scan);
  };
  scan(fnNode.body);
  return selfCalled;
}

function markerAt(lines, line) {
  const own = lines[line - 1] ?? "";
  if (ALLOWED_MARKER.test(own)) {
    return "allowed";
  }
  for (let cursor = line - 2; cursor >= 0; cursor -= 1) {
    const text = (lines[cursor] ?? "").trim();
    if (text === "") {
      continue;
    }
    if (!text.startsWith("//") && !text.startsWith("*") && !text.startsWith("/*")) {
      return null;
    }
    if (ALLOWED_MARKER.test(text)) {
      return "allowed";
    }
  }
  return null;
}

/**
 * Pure AST classifier for a single TypeScript source string.
 * Returns one finding per violating line with `{ line, rule, detail, marker }`.
 */
export function findViolations(content, fileName = "probe.ts") {
  if (!SCAN_PREFILTER.test(content)) {
    return [];
  }
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const lines = content.split("\n");
  const found = [];
  const seenLines = new Set();

  const record = (node, rule, detail) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (seenLines.has(line)) {
      return;
    }
    seenLines.add(line);
    found.push({ line, rule, detail, marker: markerAt(lines, line) });
  };

  const visit = (node, inLoop, inRecursiveFn) => {
    let nextRec = inRecursiveFn;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const fnName = enclosingFunctionName(node);
      if (fnName && functionCallsSelf(node, fnName)) {
        nextRec = true;
      }
    }

    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const calleeText = node.expression.getText(sourceFile);
      const arg0 = node.arguments[0]?.getText(sourceFile) ?? "";
      const arg1 = node.arguments[1]?.getText(sourceFile) ?? "";

      if (name && DIR_READ_CALLS.has(name)) {
        if (/recursive\s*:\s*true/.test(arg1)) {
          record(node, "recursive-readdir", `${calleeText}(${arg0}, ${arg1}) recursively walks an entire tree`);
        } else if (ROOT_DIR_ARG.test(arg0)) {
          record(node, "root-readdir", `${calleeText}(${arg0}) lists an entire root directory`);
        } else if (inLoop || nextRec) {
          record(
            node,
            "recursive-or-loop-readdir",
            `${calleeText}(${arg0}) walks directories in a ${nextRec ? "recursive function" : "loop"}`,
          );
        }
      } else if (name && GLOB_CALLS.has(name) && /\*\*/.test(arg0)) {
        record(node, "glob-deep-walk", `${calleeText}(${arg0}) walks a deep '**' glob`);
      } else if (calleeText === "SessionManager.open") {
        record(node, "whole-transcript-read", "SessionManager.open parses the whole transcript in its constructor");
      } else if (inLoop && name && READ_FILE_CALLS.has(name) && TRANSCRIPT_ARG.test(arg0)) {
        record(node, "whole-transcript-read", `${calleeText}(${arg0}) reads whole transcript files in a loop`);
      } else if (calleeText === "SessionStore.forEach") {
        record(node, "whole-session-scan", "SessionStore.forEach scans every session row in the store");
      } else if (name && WHOLE_STORE_CALLS.has(name)) {
        record(node, "whole-session-scan", `${name}() materializes the whole session store`);
      } else if (inLoop && name && EXPENSIVE_LOOP_LOADS.has(name)) {
        record(node, "loop-expensive-load", `${calleeText}() called inside a loop`);
      } else if (inLoop && (name === "readFile" || name === "readFileSync") && CONFIG_READ_ARG.test(arg0)) {
        record(node, "loop-expensive-load", `${calleeText}(${arg0}) reads config inside a loop`);
      } else if (name === "prepare" && arg0) {
        const sql = arg0.replace(/\s+/g, " ");
        if (/\bSELECT\b/i.test(sql) && /\bFROM\s+(sessions|session_index|session_locator_state)\b/i.test(sql)) {
          const hasLimit = /\bLIMIT\b/i.test(sql);
          const hasAggregate = /\b(COUNT|MAX|MIN|SUM)\s*\(/i.test(sql) || /\bSELECT\s+1\b/i.test(sql);
          const hasPointWhere =
            /\bWHERE\b[^;]*(\b(sessionKey|session_key|id|agentId|agent_id)\s*(=|IN\s*\()|=\s*\?)/i.test(sql);
          if (!hasLimit && !hasAggregate && !hasPointWhere) {
            record(
              node,
              "unbounded-session-sql",
              `unbounded SQL select over session table without LIMIT: ${sql.slice(0, 90)}`,
            );
          }
        }
      }

      // Only the callback arguments of `.map`/`.filter`/etc. run per element —
      // never the receiver expression (`loadConfig().agents.map(...)`).
      if (ts.isPropertyAccessExpression(node.expression) && LOOPING_METHODS.has(node.expression.name.text)) {
        visit(node.expression, inLoop, nextRec);
        for (const arg of node.arguments) {
          visit(arg, true, nextRec);
        }
        return;
      }
    }

    // For loop statements, only the body (and condition/increment for `for(;;)`)
    // executes repeatedly; the iterable expression runs once.
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      visit(node.initializer, inLoop, nextRec);
      visit(node.expression, inLoop, nextRec);
      visit(node.statement, true, nextRec);
      return;
    }
    if (ts.isForStatement(node)) {
      if (node.initializer) {
        visit(node.initializer, inLoop, nextRec);
      }
      if (node.condition) {
        visit(node.condition, true, nextRec);
      }
      if (node.incrementor) {
        visit(node.incrementor, true, nextRec);
      }
      visit(node.statement, true, nextRec);
      return;
    }
    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      visit(node.expression, true, nextRec);
      visit(node.statement, true, nextRec);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inLoop, nextRec));
  };

  visit(sourceFile, false, false);
  return found.toSorted((left, right) => left.line - right.line);
}

/**
 * Walk the static import graph from `HOT_PATH_ENTRIES`, stopping before
 * `GRAPH_STOPS` edges and skipping type-only imports.
 */
export function buildHotPathGraph(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const entries = options.entries ?? HOT_PATH_ENTRIES;
  const stops = new Set((options.stops ?? GRAPH_STOPS).map((stop) => stop.file));
  const reachedFrom = new Map();
  const contentByFile = new Map();
  const missingEntries = [];
  const queue = [];

  for (const entry of entries) {
    const file = path.join(root, entry.file);
    if (!fs.existsSync(file)) {
      missingEntries.push(entry.file);
      continue;
    }
    if (!reachedFrom.has(file)) {
      reachedFrom.set(file, null);
      queue.push(file);
    }
  }

  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const content = fs.readFileSync(file, "utf-8");
    contentByFile.set(file, content);
    for (const target of extractRelativeImports(file, content)) {
      const targetRel = path.relative(root, target).split(path.sep).join("/");
      if (stops.has(targetRel)) {
        continue;
      }
      if (!reachedFrom.has(target)) {
        reachedFrom.set(target, file);
        queue.push(target);
      }
    }
  }

  return { reachedFrom, contentByFile, missingEntries };
}

function importChainFor(reachedFrom, file, root) {
  const chain = [];
  let cursor = file;
  while (cursor) {
    chain.push(path.relative(root, cursor).split(path.sep).join("/"));
    cursor = reachedFrom.get(cursor) ?? null;
  }
  return chain.toReversed();
}

/**
 * Walk the hot-path graph and classify every scan site against inline markers
 * and `ALLOWLISTED_SCAN_SITES`.
 */
export function scanHotPaths(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const owners = new Set((options.owners ?? STORE_OWNERS).map((owner) => owner.file));
  const allowlist = options.allowlist ?? ALLOWLISTED_SCAN_SITES;
  const allowByKey = new Map();
  for (const entry of allowlist) {
    allowByKey.set(`${entry.file}::${entry.rule}`, entry);
  }

  const { reachedFrom, contentByFile, missingEntries } = buildHotPathGraph(options);
  const unmarked = [];
  const allowed = [];
  const matchedAllowKeys = new Set();

  for (const file of [...reachedFrom.keys()].toSorted((left, right) => left.localeCompare(right))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (owners.has(rel)) {
      continue;
    }
    const content = contentByFile.get(file) ?? fs.readFileSync(file, "utf-8");
    for (const violation of findViolations(content, rel)) {
      const site = { ...violation, file: rel };
      if (violation.marker === "allowed") {
        allowed.push({ ...site, source: "inline" });
        continue;
      }
      const key = `${rel}::${violation.rule}`;
      const allowEntry = allowByKey.get(key);
      if (allowEntry) {
        matchedAllowKeys.add(key);
        allowed.push({ ...site, source: allowEntry.pendingPr ? `pending:${allowEntry.pendingPr}` : "allowlist" });
        continue;
      }
      site.chain = importChainFor(reachedFrom, file, root);
      unmarked.push(site);
    }
  }

  // Non-pending allowlist entries whose files no longer exist are reported as
  // missing; pendingPr entries are intentionally stale-tolerant until their PR lands.
  const stalePending = [];
  for (const entry of allowlist) {
    const key = `${entry.file}::${entry.rule}`;
    if (entry.pendingPr && !matchedAllowKeys.has(key)) {
      stalePending.push(entry);
    }
  }

  return {
    modules: reachedFrom.size,
    missingEntries,
    unmarked,
    allowed,
    stalePending,
  };
}

function walkTsProductionFiles(dir, out = []) {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsProductionFiles(full, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.includes("test-helpers") &&
      !entry.name.includes("e2e-harness")
    ) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Scan all production `.ts` files under `src/` for `startPeriodicTask(...)` and
 * `registerMaintenanceJob(...)` calls and ensure every registration is listed
 * in `REGISTERED_PERIODIC_JOBS` (or marked inline with `whole-scan: allowed because`).
 */
export function scanPeriodicJobs(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const registry = options.registry ?? REGISTERED_PERIODIC_JOBS;
  const registeredByFileAndName = new Set(registry.map((item) => `${item.file}::${item.name}`));
  const files = walkTsProductionFiles(path.join(root, "src")).toSorted((a, b) => a.localeCompare(b));
  const unregistered = [];
  const registered = [];

  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (rel === "src/gateway/maintenance-scheduler.ts" || rel === "src/infra/periodic-tasks.ts") {
      continue;
    }
    const content = fs.readFileSync(file, "utf-8");
    if (!PERIODIC_REG_PREFILTER.test(content)) {
      continue;
    }
    const sourceFile = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const lines = content.split("\n");

    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "startPeriodicTask" || node.expression.text === "registerMaintenanceJob")
      ) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        let jobName = "<dynamic>";
        const arg0 = node.arguments[0];
        if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "name") {
              jobName = ts.isStringLiteral(prop.initializer)
                ? prop.initializer.text
                : prop.initializer.getText(sourceFile);
            }
          }
        }
        const entry = { file: rel, line, kind: node.expression.text, name: jobName };
        if (markerAt(lines, line) === "allowed" || registeredByFileAndName.has(`${rel}::${jobName}`)) {
          registered.push(entry);
        } else {
          unregistered.push(entry);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return { registered, unregistered };
}

function main() {
  const started = Date.now();
  const hot = scanHotPaths();
  const periodic = scanPeriodicJobs();
  const elapsedMs = Date.now() - started;

  if (hot.missingEntries.length > 0) {
    console.error("check-runtime-whole-scans: HOT_PATH_ENTRIES that no longer exist:");
    for (const file of hot.missingEntries) {
      console.error(`  ${file}`);
    }
    console.error("Update HOT_PATH_ENTRIES in runtime/scripts/check-runtime-whole-scans.mjs.");
    process.exitCode = 1;
    return;
  }

  if (hot.unmarked.length > 0) {
    console.error("Unbounded whole-scan shape found on a timer, RPC, broadcast, or startup path:");
    console.error("");
    for (const site of hot.unmarked) {
      console.error(`  ${site.file}:${site.line}  (${site.rule})`);
      console.error(`    ${site.detail}`);
      console.error(`    reached via: ${site.chain.join(" -> ")}`);
    }
    console.error("");
    console.error("Fix the scan (use an index, counter, page LIMIT, or mtime/dirty cache),");
    console.error("or mark a genuinely bounded site with:");
    console.error("  // whole-scan: allowed because <reason and what bounds N>");
    console.error("or add it to ALLOWLISTED_SCAN_SITES in runtime/scripts/check-runtime-whole-scans.mjs.");
    process.exitCode = 1;
    return;
  }

  if (periodic.unregistered.length > 0) {
    console.error("Unregistered periodic task or maintenance job found:");
    console.error("");
    for (const job of periodic.unregistered) {
      console.error(`  ${job.file}:${job.line}  ${job.kind} name=${job.name}`);
    }
    console.error("");
    console.error("Every timer must declare what bounds its work: add it to REGISTERED_PERIODIC_JOBS");
    console.error("in runtime/scripts/check-runtime-whole-scans.mjs with its bound, or annotate the");
    console.error("call with `// whole-scan: allowed because <reason and what bounds N>`.");
    process.exitCode = 1;
    return;
  }

  console.log(
    `check-runtime-whole-scans: OK -- ${hot.modules} hot-path modules, ` +
      `${hot.allowed.length} bounded/allowlisted site(s), ` +
      `${periodic.registered.length} registered periodic job(s)` +
      (hot.stalePending.length > 0 ? `, ${hot.stalePending.length} pending-PR entry(ies) ready to prune` : "") +
      ` (${elapsedMs} ms)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
