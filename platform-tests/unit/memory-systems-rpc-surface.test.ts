/**
 * The `memory_systems.*` RPC surface (chunk 20 pins, 2026-08-30, before the
 * cutover to core handlers).
 *
 * Twenty-two methods; nine were driven by a suite and THIRTEEN were named
 * nowhere in the test trees. An RPC cutover runs every suite that names the
 * method, so a name no suite mentions is a name the cutover cannot guard: it
 * could stop being registered, change its refusal, or lose its domain event,
 * and every check in the ladder would stay green.
 *
 * These drive the handlers where they sit today. They must read the same after
 * the module becomes `coreGatewayHandlers` entries.
 *
 * Every double names the REAL runtime module the handler binds through its
 * seam, so the same doubles bite on both sides of the move.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  deleteMemorySystem: vi.fn(),
  getMemorySystem: vi.fn(),
  registerMemorySystem: vi.fn(),
  scanForMemorySystems: vi.fn(),
  listTrashedMemorySystems: vi.fn(),
  resolveTrashedMemorySystemPath: vi.fn(),
}));
const emitMemorySystemsUpdated = vi.hoisted(() => vi.fn());
const engram = vi.hoisted(() => ({
  deleteCoordinatedMemory: vi.fn(),
  readCoordinatedMemorySettings: vi.fn(),
  writeCoordinatedMemorySettings: vi.fn(),
}));
// The Fold half of a delete. Doubled here, driven for real against a database
// in platform-tests/unit/fold-memory-heal.test.ts -- what this file pins is
// the handler's own contract: what it asks, what it deletes, what it answers.
const foldManager = vi.hoisted(() => ({
  pendingFoldProjectForMemorySystem: vi.fn(),
  deleteFoldProjectForMemorySystem: vi.fn(),
  getMemorySystemFoldStatus: vi.fn(),
}));
const foldRuntime = vi.hoisted(() => ({
  runtimeForMemory: vi.fn(),
  health: vi.fn(),
  pause: vi.fn(),
  usage: vi.fn(),
  reindex: vi.fn(),
}));
const firstModelReindex = vi.hoisted(() => ({
  hasUsableChatModel: vi.fn(),
}));
const manage = vi.hoisted(() => ({ attachFoldToDiscoveredMemorySystems: vi.fn() }));

vi.mock("../../runtime/src/knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/memory-systems.js")>()),
  ...store,
}));
vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/domain-events/publishers.js")>()),
  emitMemorySystemsUpdated,
}));
vi.mock("../../runtime/src/engram/coordinator-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/engram/coordinator-bridge.js")>()),
  ...engram,
}));
vi.mock("../../runtime/src/knowledge/fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-manager.js")>()),
  ...foldManager,
}));
vi.mock("../../runtime/src/knowledge/fold-runtime/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-runtime/service.js")>()),
  getFoldRuntimeService: () => foldRuntime,
}));
vi.mock("../../runtime/src/knowledge/fold-first-model-reindex.js", () => ({
  hasUsableChatModel: firstModelReindex.hasUsableChatModel,
}));
vi.mock("../../runtime/src/knowledge/memory-system-manage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/memory-system-manage.js")>()),
  attachFoldToDiscoveredMemorySystems: manage.attachFoldToDiscoveredMemorySystems,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { memorySystemsHandlers } from "../../runtime/src/gateway/server-methods/memory-systems.js";

const ALL_METHODS = [
  "memory_systems.attach_fold",
  "memory_systems.delete",
  "memory_systems.fold_pause",
  "memory_systems.fold_reindex",
  "memory_systems.fold_resume",
  "memory_systems.fold_status",
  "memory_systems.fold_usage",
  "memory_systems.get",
  "memory_systems.global_access_get",
  "memory_systems.global_access_set",
  "memory_systems.list",
  // New in core with the Player One MCP work (private-repo/1p/plans/easy-mcp/PLAN.md), not
  // moved: it reads a file under a Memory Space's indexed root.
  "memory_systems.register",
  "memory_systems.scan",
  "memory_systems.set_fold_project",
  // `memory_systems.set_title` is `memory_spaces.set_title` now, one rename for every kind of memory space,
  // pinned in runtime/src/gateway/server-methods/memory-space-title.test.ts.
  "memory_systems.settings_get",
  "memory_systems.settings_set",
  "memory_systems.sleep_trigger",
  "memory_systems.trash_list",
  "memory_systems.trash_purge",
  "memory_systems.update_access",
];

function handlers(): Map<string, (r: unknown) => Promise<void>> {
  // A core handler table now, not a plugin registrar: the table IS the surface.
  return new Map<string, (r: unknown) => Promise<void>>(
    Object.entries(memorySystemsHandlers) as Array<[string, (r: unknown) => Promise<void>]>,
  );
}

async function call(method: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; payload: any }> {
  const handler = handlers().get(method);
  if (!handler) throw new Error(`${method} was not registered`);
  let response: { ok: boolean; payload: any } | undefined;
  await handler({
    params,
    respond(ok: boolean, payload: unknown) { response = { ok, payload }; },
    context: { broadcast: vi.fn() },
  } as never);
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

beforeEach(() => {
  for (const fn of Object.values(store)) fn.mockReset();
  for (const fn of Object.values(engram)) fn.mockReset();
  for (const fn of Object.values(foldRuntime)) fn.mockReset();
  manage.attachFoldToDiscoveredMemorySystems.mockReset().mockResolvedValue([]);
  // Nothing to ask about is the state every case that is not about Fold runs in.
  foldManager.pendingFoldProjectForMemorySystem.mockReset().mockResolvedValue(null);
  foldManager.deleteFoldProjectForMemorySystem
    .mockReset()
    .mockResolvedValue({ deleted: true, project: "fp-1" });
  foldManager.getMemorySystemFoldStatus.mockReset();
  firstModelReindex.hasUsableChatModel.mockReset().mockResolvedValue(true);
  emitMemorySystemsUpdated.mockReset();
  store.getMemorySystem.mockReturnValue(null);
  store.deleteMemorySystem.mockReturnValue(true);
});

afterEach(() => { vi.clearAllMocks(); });

describe("the memory_systems RPC registration", () => {
  it("registers exactly these twenty methods", () => {
    // The census the cutover is checked against: every one of these becomes a
    // `coreGatewayHandlers` key, joins `method-scopes.ts`, and appears in the
    // advertised list. A name lost in the move fails here first. Twenty-two
    // moved from the plugin and `read_file` joined later; `context_search` and
    // `read_file` moved to the operator's memory search (`memory-search.ts`,
    // 2026-11-20), pinned in mcp-memory-surface.test.ts; `set_title` became
    // `memory_spaces.set_title` the same day.
    expect([...handlers().keys()].sort()).toEqual([...ALL_METHODS].sort());
  });
});

describe("memory_systems refusals that no suite named", () => {
  it("register requires the three identifying fields", async () => {
    const { ok, payload } = await call("memory_systems.register", { slug: "s" });
    expect(ok).toBe(false);
    expect(payload).toEqual({ error: "slug, workspace_path, and system_root are required" });
    expect(store.registerMemorySystem).not.toHaveBeenCalled();
  });

  it("scan and trash_list both require a non-empty workspace_paths[]", async () => {
    expect((await call("memory_systems.scan", {})).payload)
      .toEqual({ error: "workspace_paths[] is required" });
    // A list of non-strings is an empty list, not a scan of nothing in particular.
    expect((await call("memory_systems.scan", { workspace_paths: [1, 2] })).payload)
      .toEqual({ error: "workspace_paths[] is required" });
    expect((await call("memory_systems.trash_list", {})).payload)
      .toEqual({ error: "workspace_paths[] is required" });
    expect(store.scanForMemorySystems).not.toHaveBeenCalled();
    expect(store.listTrashedMemorySystems).not.toHaveBeenCalled();
  });

  it("trash_purge requires both halves of the path it will delete", async () => {
    expect((await call("memory_systems.trash_purge", { workspace_path: "/srv/w" })).payload)
      .toEqual({ error: "workspace_path and dir_name are required" });
    expect(store.resolveTrashedMemorySystemPath).not.toHaveBeenCalled();
  });

  it("settings_get and settings_set refuse a missing slug, then a missing system", async () => {
    expect((await call("memory_systems.settings_get", {})).payload).toEqual({ error: "missing slug" });
    expect((await call("memory_systems.settings_set", { slug: "s" })).payload)
      .toEqual({ error: "slug and settings are required" });

    store.getMemorySystem.mockReturnValue(null);
    expect((await call("memory_systems.settings_get", { slug: "gone" })).payload)
      .toEqual({ error: "memory system not found: gone" });
    expect((await call("memory_systems.settings_set", { slug: "gone", settings: {} })).payload)
      .toEqual({ error: "memory system not found: gone" });
  });

  it("attach_fold, fold_status and set_fold_project refuse a missing slug", async () => {
    expect((await call("memory_systems.attach_fold", {})).payload).toEqual({ error: "missing slug" });
    expect((await call("memory_systems.fold_status", {})).payload).toEqual({ error: "missing slug" });
    expect((await call("memory_systems.set_fold_project", {})).payload).toEqual({ error: "slug is required" });
  });

  it("the fold runtime verbs use a coded refusal, not a bare sentence", async () => {
    // These three answer a UI that switches on `error`; the others predate that
    // and answer prose. Both shapes are contracts and neither is tidied here.
    for (const method of ["memory_systems.fold_pause", "memory_systems.fold_reindex", "memory_systems.fold_usage"]) {
      expect((await call(method, { slug: "   " })).payload)
        .toEqual({ error: "slug_required", message: "slug is required" });
    }
  });

  it("fold_pause validates `until` and fold_usage validates `range` before any runtime call", async () => {
    expect((await call("memory_systems.fold_pause", { slug: "s", until: 123 })).payload)
      .toEqual({ error: "invalid_until", message: "until must be an RFC 3339 timestamp or null" });
    expect((await call("memory_systems.fold_usage", { slug: "s", range: "30d" })).payload)
      .toEqual({ error: "invalid_range", message: "range must be 24h or 7d" });
    expect(foldRuntime.runtimeForMemory).not.toHaveBeenCalled();
  });
});

describe("memory_systems writes announce themselves", () => {
  it("register emits memory_systems.updated for the new slug", async () => {
    store.registerMemorySystem.mockReturnValue({ slug: "fresh" });
    const { ok } = await call("memory_systems.register", {
      slug: "fresh", workspace_path: "/srv/w", system_root: "/srv/w/fresh",
    });

    expect(ok).toBe(true);
    expect(emitMemorySystemsUpdated).toHaveBeenCalledWith("fresh", { action: "register" });
  });

  it("scan announces only when it actually registered something", async () => {
    store.scanForMemorySystems.mockReturnValue({ registered: [], skipped: ["a"] });
    await call("memory_systems.scan", { workspace_paths: ["/srv/w"] });
    // A sweep that found nothing new must not wake every UI listening.
    expect(emitMemorySystemsUpdated).not.toHaveBeenCalled();

    store.scanForMemorySystems.mockReturnValue({ registered: ["b"], skipped: [] });
    await call("memory_systems.scan", { workspace_paths: ["/srv/w"] });
    expect(emitMemorySystemsUpdated).toHaveBeenCalledWith("*", {
      action: "scan",
      report: { registered: ["b"], skipped: [] },
    });
    // A refresh of rows that already existed is not a discovery: Fold is not
    // touched for it.
    expect(manage.attachFoldToDiscoveredMemorySystems).not.toHaveBeenCalled();
  });

  it("scan attaches Fold to the Spaces it discovered and reports what each got", async () => {
    // The Memories page's Rescan button and the rescan tool share the sweep;
    // a Space the sweep discovered is invisible to context_search until it
    // has a Fold project, so both callers attach one (#704's reading on mai:
    // a recovered primary took saves and answered no searches).
    store.scanForMemorySystems.mockReturnValue({ registered: ["b", "c"], discovered: ["c"], skipped: [] });
    manage.attachFoldToDiscoveredMemorySystems.mockResolvedValue([
      { slug: "c", fold_project: "c", fold_project_id: "fp-c", indexing: "reindex_queued" },
    ]);
    const res = await call("memory_systems.scan", { workspace_paths: ["/srv/w"] });
    expect(manage.attachFoldToDiscoveredMemorySystems).toHaveBeenCalledWith(["c"]);
    expect(res.ok).toBe(true);
    expect(res.payload.report.fold_attached).toEqual([
      { slug: "c", fold_project: "c", fold_project_id: "fp-c", indexing: "reindex_queued" },
    ]);
    // The announcement carries the sweep's own report and goes out after the
    // attach, so a page refreshing on it reads the bound rows.
    expect(emitMemorySystemsUpdated).toHaveBeenCalledWith("*", {
      action: "scan",
      report: { registered: ["b", "c"], discovered: ["c"], skipped: [] },
    });
    const attachOrder = manage.attachFoldToDiscoveredMemorySystems.mock.invocationCallOrder[0];
    const emitOrder = emitMemorySystemsUpdated.mock.invocationCallOrder[0];
    expect(attachOrder).toBeLessThan(emitOrder);
  });

  it("settings_set announces its own slug", async () => {
    store.getMemorySystem.mockReturnValue({ slug: "s" });
    engram.writeCoordinatedMemorySettings.mockResolvedValue({ sleep: { enabled: true } });
    const { ok, payload } = await call("memory_systems.settings_set", { slug: "s", settings: { sleep: { enabled: true } } });
    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, settings: { sleep: { enabled: true } } });
    expect(emitMemorySystemsUpdated).toHaveBeenCalledWith("s", { action: "settings_set" });
  });

  it("trash_purge deletes the resolved path and announces the purge", async () => {
    store.resolveTrashedMemorySystemPath.mockReturnValue("/srv/w/.trash/old");
    const { ok, payload } = await call("memory_systems.trash_purge", {
      workspace_path: "/srv/w", dir_name: "old",
    });

    // The path is RESOLVED, never taken from the caller: dir_name is attacker
    // -controlled in the sense that a UI supplies it, and the resolver is what
    // keeps a purge inside the workspace's own trash.
    expect(store.resolveTrashedMemorySystemPath).toHaveBeenCalledWith("/srv/w", "old");
    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, path: "/srv/w/.trash/old" });
    expect(emitMemorySystemsUpdated).toHaveBeenCalledWith("*", {
      action: "trash_purge",
      path: "/srv/w/.trash/old",
    });
  });

  // Operator ruling, 2026-09-04: "deleting a memory space should ask whether or
  // not to delete fold also." This handler is what the Memories page's Remove
  // dialog calls. It used to drop the row and leave the Space's Fold project on
  // the Fold server, reachable by nothing.
  it("deletes nothing and asks when a bound Space's delete carries no answer", async () => {
    store.getMemorySystem.mockReturnValue({
      slug: "work", workspace_path: "/srv/w", system_root: "/srv/w/memories/work",
      fold_project: "work-idx", fold_project_id: "fp-1",
    });
    foldManager.pendingFoldProjectForMemorySystem.mockResolvedValue({
      project: "work-idx", project_id: "fp-1", memory_count: 1204,
    });

    const { ok, payload } = await call("memory_systems.delete", { slug: "work" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("fold_project_decision_required");
    expect(payload.fold_project).toBe("work-idx");
    expect(payload.fold_memory_count).toBe(1204);
    // Not the coordinator row, not the registry row, not the index: a refusal
    // that had already half-deleted the Space would be no question at all.
    expect(engram.deleteCoordinatedMemory).not.toHaveBeenCalled();
    expect(store.deleteMemorySystem).not.toHaveBeenCalled();
    expect(foldManager.deleteFoldProjectForMemorySystem).not.toHaveBeenCalled();
  });

  it("deletes the index on true and answers with what went", async () => {
    store.getMemorySystem.mockReturnValue({
      slug: "work", workspace_path: "/srv/w", system_root: "/srv/w/memories/work",
      fold_project: "work-idx", fold_project_id: "fp-1",
    });

    const { ok, payload } = await call("memory_systems.delete", {
      slug: "work", delete_fold_project: true,
    });

    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, trashed_to: null, fold_project: "fp-1", fold_project_deleted: true });
    expect(foldManager.deleteFoldProjectForMemorySystem).toHaveBeenCalledTimes(1);
    // Asked nothing: the caller answered.
    expect(foldManager.pendingFoldProjectForMemorySystem).not.toHaveBeenCalled();
  });

  it("keeps the index on false and names what it left behind", async () => {
    store.getMemorySystem.mockReturnValue({
      slug: "work", workspace_path: "/srv/w", system_root: "/srv/w/memories/work",
      fold_project: "work-idx", fold_project_id: "fp-1",
    });

    const { ok, payload } = await call("memory_systems.delete", {
      slug: "work", delete_fold_project: false,
    });

    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, trashed_to: null, fold_project: "work-idx", fold_project_deleted: false });
    expect(foldManager.deleteFoldProjectForMemorySystem).not.toHaveBeenCalled();
    expect(store.deleteMemorySystem).toHaveBeenCalledWith("work");
  });

  it("asks nothing about a Space with no index of its own", async () => {
    // The control: an unbound Space deletes exactly as it did before the ruling.
    store.getMemorySystem.mockReturnValue({
      slug: "plain", workspace_path: "/srv/w", system_root: "/srv/w/memories/plain",
      fold_project: null, fold_project_id: null,
    });

    const { ok, payload } = await call("memory_systems.delete", { slug: "plain" });

    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, trashed_to: null, fold_project: null, fold_project_deleted: null });
    expect(store.deleteMemorySystem).toHaveBeenCalledWith("plain");
  });

  it("settings_get reads through the coordinator bridge for the row's own slug", async () => {
    store.getMemorySystem.mockReturnValue({ slug: "canonical" });
    engram.readCoordinatedMemorySettings.mockResolvedValue({ sleep: { enabled: false } });
    const { ok, payload } = await call("memory_systems.settings_get", { slug: "Canonical" });

    expect(ok).toBe(true);
    // The ROW's slug, not the caller's spelling.
    expect(engram.readCoordinatedMemorySettings).toHaveBeenCalledWith("canonical");
    expect(payload).toEqual({ settings: { sleep: { enabled: false } } });
  });
});

describe("memory_systems.fold_status waiting_for_ai_account derivation", () => {
  const liveStatus = {
    slug: "team-notes",
    configured: true,
    health: "live",
    fold_project: "team-notes",
    fold_project_id: "proj-1",
    shared_with_workspace: false,
    project_slug: "team-notes",
    root_path: "/workspaces/main/memory",
    memory_count: 0,
    expected_root: "/workspaces/main/memory",
    source_files: 6,
    last_indexed: null,
  };

  function pausedProviderUnavailableItem() {
    return {
      runtime_id: "rt-1",
      ok: true,
      project: { id: "proj-1", slug: "team-notes", name: "Team notes" },
      health: { status: "waiting" },
      last_job: {
        id: "job-1",
        status: "paused",
        phase: "waiting",
        waiting: true,
        failed: false,
        blockedReason: "provider_unavailable",
        processedItems: 0,
        totalItems: 6,
        failedItems: 0,
        progressPercent: 0,
        description: "paused",
      },
    };
  }

  it("sets waiting_for_ai_account: true when paused with provider_unavailable and no chat model is connected", async () => {
    foldManager.getMemorySystemFoldStatus.mockResolvedValue(liveStatus);
    foldRuntime.runtimeForMemory.mockResolvedValue({ runtime_id: "rt-1" });
    foldRuntime.health.mockResolvedValue({ items: [pausedProviderUnavailableItem()] });
    firstModelReindex.hasUsableChatModel.mockResolvedValue(false);

    const { ok, payload } = await call("memory_systems.fold_status", { slug: "team-notes" });
    expect(ok).toBe(true);
    expect(payload.waiting_for_ai_account).toBe(true);
    expect(firstModelReindex.hasUsableChatModel).toHaveBeenCalledTimes(1);
  });

  it("omits waiting_for_ai_account when a chat model IS connected (embedding outage keeps today's copy)", async () => {
    foldManager.getMemorySystemFoldStatus.mockResolvedValue(liveStatus);
    foldRuntime.runtimeForMemory.mockResolvedValue({ runtime_id: "rt-1" });
    foldRuntime.health.mockResolvedValue({ items: [pausedProviderUnavailableItem()] });
    firstModelReindex.hasUsableChatModel.mockResolvedValue(true);

    const { ok, payload } = await call("memory_systems.fold_status", { slug: "team-notes" });
    expect(ok).toBe(true);
    expect("waiting_for_ai_account" in payload).toBe(false);
    expect(firstModelReindex.hasUsableChatModel).toHaveBeenCalledTimes(1);
  });

  it("skips chat model lookup and omits waiting_for_ai_account when the job is not paused for provider_unavailable", async () => {
    foldManager.getMemorySystemFoldStatus.mockResolvedValue(liveStatus);
    foldRuntime.runtimeForMemory.mockResolvedValue({ runtime_id: "rt-1" });
    foldRuntime.health.mockResolvedValue({
      items: [{ runtime_id: "rt-1", ok: true, health: { status: "ready" }, last_job: { status: "completed", blockedReason: null } }],
    });

    const { ok, payload } = await call("memory_systems.fold_status", { slug: "team-notes" });
    expect(ok).toBe(true);
    expect("waiting_for_ai_account" in payload).toBe(false);
    expect(firstModelReindex.hasUsableChatModel).not.toHaveBeenCalled();
  });
});
