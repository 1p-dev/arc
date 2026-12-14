import type { GatewayClient } from "../gateway/client";
import type { ContextSearchHit } from "../gateway/jobsApi";
import { getOrchestrationEventStream } from "../gateway/orchestrationEvents";
import { ResourceMonitor } from "./resource-monitor";

// ---------------------------------------------------------------------------
// Types (mirror plugin/src/memory-systems.ts row shape)
// ---------------------------------------------------------------------------

export type Audience = "internal" | "public";

export interface AccessAgentEntry {
  r: boolean;
  w: boolean;
  /** "search-default" — when true, this memory system is included in the
   *  agent's `context_search` auto fan-out. When false (and `r: true`),
   *  the agent can still query the system by targeting its slug
   *  explicitly. Optional in the wire format for back-compat; missing
   *  defaults to `r` on the server. */
  s?: boolean;
}

export interface AccessJson {
  audience: Audience;
  owners: string[];
  agents: Record<string, AccessAgentEntry>;
}

export interface HeldBackMemoryNote {
  name: string;
  path: string;
  reason: string;
  heldAt: string;
}

export interface MemorySystemRow {
  slug: string;
  /** The space's registry id: the id its project links, every-project link and search settings name it by. */
  memory_id: string;
  /** Its memory space ref (`arc://<host>/<memory id>`), the name every output gives it; absent with no public address. */
  ref?: string;
  workspace_path: string;
  system_root: string;
  audience: Audience;
  purpose: string | null;
  /** Display title — cache of the README H1. Null → fall back to slug. */
  title: string | null;
  /** Recall-time summary — cache of the README `## Summary`. Null → fall back to purpose. */
  summary: string | null;
  categories: string[];
  access_json: AccessJson;
  fold_project: string | null;
  fold_project_id: string | null;
  fold_endpoint_url: string | null;
  fold_token_var: string | null;
  is_legacy_engram: boolean;
  created_at: string;
  updated_at: string;
  last_indexed: string | null;
  threshold_files: number;
  threshold_minutes: number;
  sleep_enabled: boolean;
  sleep_running?: boolean;
  sleep_queue_status?: "queued" | "launching" | "running" | null;
  sleep_session_key?: string | null;
  /** Canonical scope metadata. Older runtimes may omit these fields. */
  space_kind?: "agent" | "shared";
  owner_agent_id?: string | null;
  /** First-class global scope, supplied in list snapshots when supported. */
  global_access?: GlobalMemoryAccess | null;
  last_sleep_at: string | null;
  last_sleep_started_at?: string | null;
  sleep_run_id?: string | null;
  sleep_fault_at?: string | null;
  sleep_fault_reason?: string | null;
  sleep_fault_scope?: "memory_space" | "system" | null;
  sleep_fault_permanence?: "permanent" | "transient" | "unknown" | null;
  sleep_fault_category?: string | null;
  sleep_fault_code?: string | null;
  sleep_cooldown_until?: number | null;
  sleep_held_back_notes?: HeldBackMemoryNote[] | null;
  sleep_disabled_by_fault?: boolean;
}

export type ZonePolicy = "curated" | "organize-once" | "sharded" | "untouched";

export interface MemoryZone {
  path: string;
  policy: ZonePolicy;
  mount?: string;
}

export interface MemorySystemSettings {
  sleep: {
    threshold_files: number;
    threshold_minutes: number;
    enabled: boolean;
  };
  /** Deprecated compatibility metadata. The runtime ignores it. */
  memory_write_skill: string | null;
  /** Zones under memory/ + their mutation policy. Optional in the wire format;
   *  the server preserves it across whole-object settings writes. */
  zones?: MemoryZone[] | null;
}

export interface MemorySystemDetail extends MemorySystemRow {
  readme_md: string | null;
  read_md: string | null;
  write_md: string | null;
}

export interface MemorySystemDetailResponse {
  system: MemorySystemDetail;
  inbox_count: number;
  settings: MemorySystemSettings;
  sleep_running: boolean;
  sleep_queue_status?: "queued" | "launching" | "running" | null;
  /** Session is available once the sleep worker has been accepted. */
  sleep_session_key?: string | null;
}

export interface MemorySystemsState {
  systems: MemorySystemRow[];
  /** Optional for compatibility with runtimes predating live sleep details. */
  runningSlug?: string | null;
  runningSlugs?: string[];
  runningSince?: string | null;
  runningSessionKey?: string | null;
}

// ---------------------------------------------------------------------------
// Monitor
// ---------------------------------------------------------------------------

export class MemorySystemsMonitor extends ResourceMonitor<MemorySystemsState> {
  private orchestrationUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = getOrchestrationEventStream(gateway).subscribe((event) => {
      if (event.type === "memory_systems.updated") {
        this.debouncedRefresh();
      }
    });
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    super.stop();
  }

  private debouncedRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 300);
  }

  protected async fetchData(gw: GatewayClient): Promise<MemorySystemsState> {
    const res = await gw.request("memory_systems.list", {});
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "memory_systems.list failed");
    }
    const payload = res.payload as {
      systems?: MemorySystemRow[];
      running_slug?: string | null;
      running_slugs?: string[];
      running_since?: string | null;
      running_session_key?: string | null;
    };
    return {
      systems: payload.systems ?? [],
      runningSlug: payload.running_slug,
      runningSlugs: payload.running_slugs ??
        (payload.running_slug ? [payload.running_slug] : payload.running_slug === null ? [] : undefined),
      runningSince: payload.running_since,
      runningSessionKey: payload.running_session_key,
    };
  }

  protected eventNames(): string[] {
    // SSE event is delivered via the orchestration stream subscription set up
    // in start(); the WebSocket `health` channel doesn't carry memory updates.
    return [];
  }

  protected applyEvent(): MemorySystemsState | null {
    return null;
  }
}

// ---------------------------------------------------------------------------
// One-shot RPCs (mutations, detail fetch)
// ---------------------------------------------------------------------------

export async function getMemorySystem(
  gw: GatewayClient,
  slug: string,
): Promise<MemorySystemDetailResponse> {
  const res = await gw.request("memory_systems.get", { slug });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? `memory_systems.get failed for ${slug}`);
  }
  return res.payload as MemorySystemDetailResponse;
}

export async function setMemorySystemSettings(
  gw: GatewayClient,
  slug: string,
  settings: MemorySystemSettings,
): Promise<void> {
  const res = await gw.request("memory_systems.settings_set", { slug, settings });
  if (!res.ok) throw new Error(res.error?.message ?? "memory_systems.settings_set failed");
}

export async function triggerSleep(gw: GatewayClient, slug: string): Promise<unknown> {
  const res = await gw.request("engram.trigger", { slug });
  if (!res.ok || !res.payload) throw new Error(res.error?.message ?? "engram.trigger failed");
  return res.payload;
}

export async function updateMemorySystemAccess(
  gw: GatewayClient,
  slug: string,
  access: AccessJson,
  actor = "ui",
): Promise<MemorySystemRow> {
  const res = await gw.request("memory_systems.update_access", { slug, access, actor });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.update_access failed");
  }
  return (res.payload as { system: MemorySystemRow }).system;
}

export type GlobalMemoryLinkPolicy = "use" | "manage";

export interface GlobalMemoryAccess {
  enabled: boolean;
  linkPolicy: GlobalMemoryLinkPolicy;
}

export async function getGlobalMemoryAccess(
  gw: GatewayClient,
  slug: string,
): Promise<GlobalMemoryAccess> {
  const res = await gw.request("memory_systems.global_access_get", { slug });
  if (!res.ok || !res.payload) {
    throw new Error(
      res.error?.message ?? "memory_systems.global_access_get failed",
    );
  }
  return res.payload as GlobalMemoryAccess;
}

export async function setGlobalMemoryAccess(
  gw: GatewayClient,
  slug: string,
  access: GlobalMemoryAccess,
  confirmGlobalWrite = false,
): Promise<GlobalMemoryAccess> {
  const res = await gw.request("memory_systems.global_access_set", {
    slug,
    enabled: access.enabled,
    linkPolicy: access.linkPolicy,
    ...(confirmGlobalWrite ? { confirmGlobalWrite: true } : {}),
  });
  if (!res.ok || !res.payload) {
    throw new Error(
      res.error?.message ?? "memory_systems.global_access_set failed",
    );
  }
  return res.payload as GlobalMemoryAccess;
}

export interface MemorySystemsScanReport {
  registered: string[];
  skipped_v1_engrams?: string[];
  errors?: Array<{ path: string; reason: string }>;
}

/** Reconcile registered roots + the default homes against disk, picking up
 *  hand-edits (e.g. a changed README title) and new/removed systems. */
export async function scanMemorySystems(
  gw: GatewayClient,
  workspacePaths: string[],
): Promise<MemorySystemsScanReport> {
  const res = await gw.request("memory_systems.scan", { workspace_paths: workspacePaths });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.scan failed");
  }
  return (res.payload as { report: MemorySystemsScanReport }).report;
}

export async function deleteMemorySystem(
  gw: GatewayClient,
  slug: string,
  opts: { trash?: boolean; deleteFoldProject?: boolean } = {},
): Promise<{ ok: boolean; trashed_to: string | null; fold_project_deleted: boolean | null }> {
  // `delete_fold_project` is always sent, never omitted: the gateway refuses a
  // delete that leaves the Space's Fold index undecided (operator ruling,
  // 2026-09-04), and the dialog above has already asked.
  const res = await gw.request("memory_systems.delete", {
    slug,
    trash: opts.trash === true,
    delete_fold_project: opts.deleteFoldProject === true,
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.delete failed");
  }
  const payload = res.payload as {
    ok: boolean;
    trashed_to?: string | null;
    fold_project_deleted?: boolean | null;
  };
  return {
    ok: payload.ok,
    trashed_to: payload.trashed_to ?? null,
    fold_project_deleted: payload.fold_project_deleted ?? null,
  };
}

export interface TrashedMemorySystem {
  workspace_path: string;
  dir_name: string;
  path: string;
  slug: string;
  trashed_at: string | null;
  file_count: number;
  size_bytes: number;
}

export async function listTrashedMemorySystems(
  gw: GatewayClient,
  workspacePaths: string[],
): Promise<TrashedMemorySystem[]> {
  const res = await gw.request("memory_systems.trash_list", { workspace_paths: workspacePaths });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.trash_list failed");
  }
  return (res.payload as { entries: TrashedMemorySystem[] }).entries;
}

export async function purgeTrashedMemorySystem(
  gw: GatewayClient,
  workspacePath: string,
  dirName: string,
): Promise<string> {
  const res = await gw.request("memory_systems.trash_purge", {
    workspace_path: workspacePath,
    dir_name: dirName,
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.trash_purge failed");
  }
  return (res.payload as { path: string }).path;
}

export interface FoldAttachmentInput {
  fold_project: string | null;
  fold_project_id?: string | null;
  fold_endpoint_url?: string | null;
  fold_token_var?: string | null;
}

export async function setMemorySystemFoldProject(
  gw: GatewayClient,
  slug: string,
  attachment: FoldAttachmentInput,
): Promise<MemorySystemRow | null> {
  const res = await gw.request("memory_systems.set_fold_project", {
    slug,
    fold_project: attachment.fold_project,
    fold_project_id: attachment.fold_project_id ?? null,
    fold_endpoint_url: attachment.fold_endpoint_url ?? null,
    fold_token_var: attachment.fold_token_var ?? null,
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.set_fold_project failed");
  }
  return (res.payload as { system: MemorySystemRow | null }).system;
}

export type MemorySystemFoldHealth =
  | "live"
  | "half_binding"
  | "stale_root"
  | "dead_binding"
  | "unbound"
  | "endpoint_mismatch"
  | "unknown";

/** Mirror of plugin/src/tools/fold-manager.ts MemorySystemFoldStatus. */
export interface MemorySystemFoldStatus {
  slug: string;
  configured: boolean;
  health: MemorySystemFoldHealth;
  fold_project: string | null;
  fold_project_id: string | null;
  shared_with_workspace: boolean;
  project_slug: string | null;
  root_path: string | null;
  memory_count: number | null;
  expected_root: string;
  source_files: number;
  last_indexed: string | null;
  /** Fold >= 0.5.50; absent or null on older gateways/servers. */
  files_skipped?: number | null;
  skipped_by_reason?: Record<string, number> | null;
  error?: string;
}

export interface MemorySystemIndexOutcome {
  status:
    | "unbound"
    | "empty_source"
    | "indexed"
    | "reindex_queued"
    | "verified"
    | "waiting"
    | "indexing"
    | "verify_failed"
    | "error";
  memory_count: number | null;
  source_files: number;
  job_id?: string | null;
  error?: string;
}

export async function getMemorySystemFoldStatus(
  gw: GatewayClient,
  slug: string,
): Promise<MemorySystemFoldStatus> {
  const res = await gw.request("memory_systems.fold_status", { slug });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.fold_status failed");
  }
  return (res.payload as { status: MemorySystemFoldStatus }).status;
}

/** Verify-and-heal the binding, then trigger + verify indexing. Backs the
 *  detail page's "Repair binding" button. */
export async function repairMemorySystemFoldBinding(
  gw: GatewayClient,
  slug: string,
): Promise<{ status: MemorySystemFoldStatus | null; indexing: MemorySystemIndexOutcome }> {
  const res = await gw.request("memory_systems.attach_fold", { slug });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.attach_fold failed");
  }
  const payload = res.payload as { status: MemorySystemFoldStatus | null; indexing: MemorySystemIndexOutcome };
  return { status: payload.status ?? null, indexing: payload.indexing };
}

/**
 * One memory space searched for the Memories page's Search tab: the runtime's
 * one operator search (the MCP server's `memory_search`), named by the space's
 * slug in `sources`, unranked so every hit comes back with its score.
 */
export async function memorySystemsContextSearch(
  gw: GatewayClient,
  args: { query: string; slug: string; limit?: number },
): Promise<{ text: string; hits: ContextSearchHit[]; indexedRoot: string | null }> {
  const res = await gw.request("memory_systems.context_search", {
    query: args.query,
    sources: [args.slug],
    raw: true,
    ...(args.limit ? { limit: args.limit } : {}),
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.context_search failed");
  }
  const payload = res.payload as {
    text: string;
    hits?: ContextSearchHit[];
    indexed_root?: string | null;
  };
  return { text: payload.text, hits: payload.hits ?? [], indexedRoot: payload.indexed_root ?? null };
}
