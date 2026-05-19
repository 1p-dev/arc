import type { GatewayClient } from "../gateway/client";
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

export interface MemorySystemRow {
  slug: string;
  workspace_path: string;
  system_root: string;
  audience: Audience;
  purpose: string | null;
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
  last_sleep_at: string | null;
}

export interface MemorySystemSettings {
  sleep: {
    threshold_files: number;
    threshold_minutes: number;
    enabled: boolean;
  };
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
}

export interface V1EngramCandidate {
  workspace_path: string;
  engram_root: string;
}

export interface MemorySystemsState {
  systems: MemorySystemRow[];
  v1EngramCandidate: V1EngramCandidate | null;
}

// ---------------------------------------------------------------------------
// Monitor
// ---------------------------------------------------------------------------

export class MemorySystemsMonitor extends ResourceMonitor<MemorySystemsState> {
  // The list RPC takes an optional workspace_path for v1-engram detection.
  // For the main UI we default to the gateway's "main" workspace, but the
  // operator can override via a setter (e.g. when viewing a specific
  // workspace's memories).
  private workspacePath: string | null = null;

  setWorkspacePath(path: string | null): void {
    this.workspacePath = path;
    void this.refresh();
  }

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
    const params: Record<string, unknown> = {};
    if (this.workspacePath) {
      params.workspace_path = this.workspacePath;
      params.include_v1_engrams = true;
    }
    const res = await gw.request("memory_systems.list", params);
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "memory_systems.list failed");
    }
    const payload = res.payload as { systems?: MemorySystemRow[]; v1_engram_candidate?: V1EngramCandidate };
    return {
      systems: payload.systems ?? [],
      v1EngramCandidate: payload.v1_engram_candidate ?? null,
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
  const res = await gw.request("memory_systems.sleep_trigger", { slug });
  if (!res.ok || !res.payload) throw new Error(res.error?.message ?? "memory_systems.sleep_trigger failed");
  return (res.payload as any).result;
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

export async function upgradeEngram(
  gw: GatewayClient,
  workspacePath: string,
  foldProject?: string | null,
): Promise<{ generated: string[]; skipped: string[]; row: MemorySystemRow }> {
  const res = await gw.request("memory_systems.upgrade_engram", {
    workspace_path: workspacePath,
    fold_project: foldProject ?? null,
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.upgrade_engram failed");
  }
  return res.payload as { generated: string[]; skipped: string[]; row: MemorySystemRow };
}

export async function deleteMemorySystem(
  gw: GatewayClient,
  slug: string,
  opts: { trash?: boolean } = {},
): Promise<{ ok: boolean; trashed_to: string | null }> {
  const res = await gw.request("memory_systems.delete", { slug, trash: opts.trash === true });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.delete failed");
  }
  const payload = res.payload as { ok: boolean; trashed_to?: string | null };
  return { ok: payload.ok, trashed_to: payload.trashed_to ?? null };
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

export async function memorySystemsContextSearch(
  gw: GatewayClient,
  args: { query: string; slug?: string; agentId?: string; limit?: number },
): Promise<string> {
  const res = await gw.request("memory_systems.context_search", {
    query: args.query,
    slug: args.slug,
    agent_id: args.agentId ?? "main",
    limit: args.limit,
  });
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message ?? "memory_systems.context_search failed");
  }
  return (res.payload as { text: string }).text;
}
