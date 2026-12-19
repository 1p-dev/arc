/**
 * The `fold.*` gateway handlers (`runtime/src/gateway/server-methods/fold.ts`,
 * moved from `plugin/src/rpc/fold.ts` by plugin-migration chunk 23).
 *
 * Written in the move series: the handlers had no rpc-level coverage as plugin
 * registrations. Pinned: the status health merge (and its unconfigured
 * short-circuit), the project wrappers' pass-through and error envelopes, the
 * runtime input validation (runtime_ids, range, until, runtime_id), the typed
 * versus sanitised error mapping, and the broadcast wiring on the mutating
 * runtime verbs (bulk progress relay plus the fold.runtime.updated signal).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { foldHandlers } from "../../runtime/src/gateway/server-methods/fold.js";
import { FoldEmbeddingUnavailableError } from "../../runtime/src/knowledge/fold-embedding-outage.js";
import { FoldReindexActionError } from "../../runtime/src/knowledge/fold-runtime/reindex.js";
import {
  FoldRuntimeServiceError,
  sanitiseFoldRuntimeError,
} from "../../runtime/src/knowledge/fold-runtime/service.js";

const holders = vi.hoisted(() => ({
  runtime: null as any,
  manager: {
    foldStatus: vi.fn(),
    foldHealth: vi.fn(),
    foldAttach: vi.fn(),
    foldDetach: vi.fn(),
    foldGetProject: vi.fn(),
    foldGetStats: vi.fn(),
    foldReindex: vi.fn(),
    foldSearch: vi.fn(),
    foldListMemories: vi.fn(),
    foldListProjects: vi.fn(),
    foldWorkspaceProjectId: vi.fn(() => "project-1"),
  },
}));

vi.mock("../../runtime/src/knowledge/fold-manager.js", () => holders.manager);
// Keep the error classes and the sanitiser REAL -- the handlers' error mapping
// is instanceof-driven, so a mocked class would break exactly what this file
// pins. Only the service accessor is replaced.
vi.mock("../../runtime/src/knowledge/fold-runtime/service.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getFoldRuntimeService: () => holders.runtime,
}));

/** No sweep has run in this file's process, which is what an empty cache looks like. */
const EMPTY_UNINDEXED = { sources: [], actionableTotal: 0, checkedAt: null, sweepFailed: false };

type Call = { ok: boolean; payload: any };

async function drive(
  method: string,
  params: Record<string, unknown>,
  context?: Record<string, unknown>,
): Promise<Call> {
  let call: Call | undefined;
  await foldHandlers[method]?.({
    params,
    respond(ok: boolean, payload: unknown) {
      call = { ok, payload };
    },
    ...(context ? { context } : {}),
  } as any);
  if (!call) throw new Error(`handler ${method} did not respond`);
  return call;
}

beforeEach(() => {
  // The deploy marker is read from the environment on every call: start each
  // test from a gateway that has none, as a hosted tenant does.
  vi.stubEnv("PLAYER_ONE_DEPLOY", undefined);
  for (const fn of Object.values(holders.manager)) fn.mockReset();
  holders.runtime = {
    list: vi.fn(),
    health: vi.fn(),
    usage: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    reindex: vi.fn(),
    retryUnindexed: vi.fn(),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("fold.* core handlers", () => {
  it("advertises the sixteen names in registration order", () => {
    expect(Object.keys(foldHandlers)).toEqual([
      "fold.status",
      "fold.projects",
      "fold.attach",
      "fold.detach",
      "fold.project",
      "fold.stats",
      "fold.reindex",
      "fold.search",
      "fold.memories",
      "fold.runtime.list",
      "fold.runtime.health",
      "fold.runtime.usage",
      "fold.runtime.pause",
      "fold.runtime.resume",
      "fold.runtime.reindex",
      "fold.runtime.retry_unindexed",
    ]);
  });

  it("short-circuits fold.status when unconfigured, without a health probe", async () => {
    holders.manager.foldStatus.mockReturnValue({ configured: false });
    const call = await drive("fold.status", {});
    // The unindexed block rides along even here: it is the sweep's cache, so it
    // costs no Fold call and an unconfigured instance simply has nothing in it.
    expect(call).toEqual({
      ok: true,
      payload: { configured: false, unindexed: EMPTY_UNINDEXED },
    });
    expect(holders.manager.foldHealth).not.toHaveBeenCalled();
  });

  it("merges the health probe into a configured fold.status", async () => {
    holders.manager.foldStatus.mockReturnValue({ configured: true, baseUrl: "http://fold" });
    holders.manager.foldHealth.mockResolvedValue({ version: "1.2.3" });
    const call = await drive("fold.status", {});
    expect(call).toEqual({
      ok: true,
      payload: {
        configured: true,
        baseUrl: "http://fold",
        healthy: true,
        version: "1.2.3",
        unindexed: EMPTY_UNINDEXED,
      },
    });
  });

  it("reports an unreachable Fold as unhealthy rather than failing fold.status", async () => {
    holders.manager.foldStatus.mockReturnValue({ configured: true });
    holders.manager.foldHealth.mockRejectedValue(new Error("down"));
    const call = await drive("fold.status", {});
    expect(call.ok).toBe(true);
    expect(call.payload).toMatchObject({ configured: true, healthy: false });
  });

  it("marks a Compose install's fold.status as self-hosted, configured or not", async () => {
    vi.stubEnv("PLAYER_ONE_DEPLOY", "compose");
    holders.manager.foldStatus.mockReturnValue({ configured: true });
    holders.manager.foldHealth.mockRejectedValue(new Error("down"));
    expect((await drive("fold.status", {})).payload).toMatchObject({
      configured: true,
      healthy: false,
      selfHosted: true,
    });

    holders.manager.foldStatus.mockReturnValue({ configured: false });
    expect((await drive("fold.status", {})).payload).toMatchObject({ configured: false, selfHosted: true });
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["another value", "helm"],
    ["a near miss", "Compose"],
  ])("leaves selfHosted off when PLAYER_ONE_DEPLOY is %s, as on a hosted tenant", async (_label, value) => {
    vi.stubEnv("PLAYER_ONE_DEPLOY", value);
    holders.manager.foldStatus.mockReturnValue({ configured: true });
    holders.manager.foldHealth.mockRejectedValue(new Error("down"));
    const call = await drive("fold.status", {});
    expect(call.ok).toBe(true);
    expect(call.payload).not.toHaveProperty("selfHosted");
  });

  it("passes the attach fields through and wraps failures in the family envelope", async () => {
    holders.manager.foldAttach.mockResolvedValue({ id: "proj" });
    const ok = await drive("fold.attach", {
      workspaceId: "ws",
      slug: "s",
      name: "n",
      description: "d",
      include: ["a"],
      exclude: ["b"],
    });
    expect(ok).toEqual({ ok: true, payload: { id: "proj" } });
    expect(holders.manager.foldAttach).toHaveBeenCalledWith({
      workspaceId: "ws",
      slug: "s",
      name: "n",
      description: "d",
      include: ["a"],
      exclude: ["b"],
      initialIndex: false,
    });

    // Only a real `true` asks for the first index; a truthy string does not.
    holders.manager.foldAttach.mockClear();
    await drive("fold.attach", { workspaceId: "ws", initialIndex: true });
    expect(holders.manager.foldAttach).toHaveBeenLastCalledWith(expect.objectContaining({ initialIndex: true }));
    await drive("fold.attach", { workspaceId: "ws", initialIndex: "true" });
    expect(holders.manager.foldAttach).toHaveBeenLastCalledWith(expect.objectContaining({ initialIndex: false }));

    holders.manager.foldAttach.mockRejectedValue(new Error("no such workspace"));
    const failed = await drive("fold.attach", { workspaceId: "missing" });
    expect(failed).toEqual({
      ok: false,
      payload: { error: "fold_attach_failed", message: "no such workspace" },
    });
  });

  it("maps fold.reindex params and surfaces typed reindex errors with details", async () => {
    holders.manager.foldReindex.mockResolvedValue({ started: true });
    const ok = await drive("fold.reindex", { workspaceId: "ws", force: true, confirm_full_reindex: true });
    expect(ok).toEqual({ ok: true, payload: { started: true } });
    expect(holders.manager.foldReindex).toHaveBeenCalledWith("ws", {
      force: true,
      confirmFullReindex: true,
    });

    holders.manager.foldReindex.mockRejectedValue(
      new FoldReindexActionError("confirmation_required", "Confirm the full reindex.", {
        indexedFiles: 12000,
      }),
    );
    const failed = await drive("fold.reindex", { workspaceId: "ws", force: true });
    expect(failed).toEqual({
      ok: false,
      payload: {
        error: "confirmation_required",
        message: "Confirm the full reindex.",
        details: { indexedFiles: 12000 },
      },
    });
  });

  it("names an embedding outage on fold.search rather than reporting a generic search failure", async () => {
    // Fold 0.5.52 answers a search during a provider outage with
    // `503 EMBEDDING_UNAVAILABLE` so callers can say "retry later" instead of
    // "search failed" (fold#41). The UI reads this envelope.
    holders.manager.foldSearch.mockRejectedValue(new FoldEmbeddingUnavailableError("429 RESOURCE_EXHAUSTED"));
    const outage = await drive("fold.search", { workspaceId: "ws", query: "q" });
    expect(outage).toEqual({
      ok: false,
      payload: {
        error: "fold_embedding_unavailable",
        message: "Fold's embedding provider is unavailable; retry later",
      },
    });

    // CONTROL: every other search failure keeps the envelope it had.
    holders.manager.foldSearch.mockRejectedValue(new Error("no such workspace"));
    const other = await drive("fold.search", { workspaceId: "ws", query: "q" });
    expect(other).toEqual({
      ok: false,
      payload: { error: "fold_search_failed", message: "no such workspace" },
    });
  });

  it("sanitises unknown runtime errors instead of leaking them", async () => {
    const raw = new Error("ECONNREFUSED 10.0.0.5:6333 secret");
    holders.runtime.list.mockRejectedValue(raw);
    const call = await drive("fold.runtime.list", {});
    const safe = sanitiseFoldRuntimeError(raw);
    expect(call).toEqual({ ok: false, payload: { error: safe.code, message: safe.message } });
  });

  it("validates runtime_ids as a non-empty string array and trims entries", async () => {
    const notArray = await drive("fold.runtime.health", { runtime_ids: "rt-1" });
    expect(notArray.ok).toBe(false);
    expect(notArray.payload).toMatchObject({ error: "invalid_runtime_ids" });

    const emptyEntry = await drive("fold.runtime.health", { runtime_ids: ["rt-1", "  "] });
    expect(emptyEntry.ok).toBe(false);
    expect(emptyEntry.payload).toMatchObject({ error: "invalid_runtime_ids" });
    expect(holders.runtime.health).not.toHaveBeenCalled();

    holders.runtime.health.mockResolvedValue({ items: [] });
    const ok = await drive("fold.runtime.health", { runtime_ids: [" rt-1 ", "rt-2"] });
    expect(ok.ok).toBe(true);
    expect(holders.runtime.health).toHaveBeenCalledWith(["rt-1", "rt-2"]);
  });

  it("gates fold.runtime.usage on the two named ranges and forwards only string bounds", async () => {
    const bad = await drive("fold.runtime.usage", { range: "30d" });
    expect(bad.ok).toBe(false);
    expect(bad.payload).toMatchObject({ error: "invalid_range" });

    holders.runtime.usage.mockResolvedValue({ totals: {} });
    const ok = await drive("fold.runtime.usage", {
      range: "7d",
      from: "2026-08-01",
      until: 42,
    });
    expect(ok.ok).toBe(true);
    expect(holders.runtime.usage).toHaveBeenCalledWith({
      runtime_ids: undefined,
      range: "7d",
      from: "2026-08-01",
    });
  });

  it("refuses a non-string non-null until on fold.runtime.pause", async () => {
    const call = await drive("fold.runtime.pause", { until: 42 });
    expect(call.ok).toBe(false);
    expect(call.payload).toMatchObject({ error: "invalid_until" });
    expect(holders.runtime.pause).not.toHaveBeenCalled();
  });

  it("wires pause progress to the bulk broadcast and signals fold.runtime.updated", async () => {
    const broadcast = vi.fn();
    holders.runtime.pause.mockImplementation(async (options: any) => {
      options.progress?.({ completed: 1, total: 2 });
      return { paused: ["rt-1"] };
    });
    const call = await drive(
      "fold.runtime.pause",
      { runtime_ids: ["rt-1"], operation_id: " op-1 ", until: null },
      { broadcast },
    );
    expect(call).toEqual({ ok: true, payload: { paused: ["rt-1"] } });
    expect(holders.runtime.pause).toHaveBeenCalledWith(
      expect.objectContaining({ runtime_ids: ["rt-1"], all: false, until: null }),
    );
    expect(broadcast).toHaveBeenNthCalledWith(1, "fold.runtime.bulk.progress", {
      operation_id: "op-1",
      action: "pause",
      completed: 1,
      total: 2,
    });
    expect(broadcast).toHaveBeenNthCalledWith(2, "fold.runtime.updated", { action: "pause" });
  });

  it("omits the progress relay without an operation_id and leaves until unset when absent", async () => {
    const broadcast = vi.fn();
    holders.runtime.resume.mockResolvedValue({ resumed: [] });
    const call = await drive("fold.runtime.resume", { all: true }, { broadcast });
    expect(call.ok).toBe(true);
    const options = holders.runtime.resume.mock.calls[0][0];
    expect(options).toEqual({ runtime_ids: undefined, all: true });
    expect("progress" in options).toBe(false);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith("fold.runtime.updated", { action: "resume" });
  });

  it("requires runtime_id on fold.runtime.reindex and names it in the updated signal", async () => {
    const missing = await drive("fold.runtime.reindex", {});
    expect(missing.ok).toBe(false);
    expect(missing.payload).toMatchObject({ error: "runtime_id_required" });

    const broadcast = vi.fn();
    holders.runtime.reindex.mockResolvedValue({ started: true });
    const ok = await drive(
      "fold.runtime.reindex",
      { runtime_id: " rt-9 ", force: true },
      { broadcast },
    );
    expect(ok).toEqual({ ok: true, payload: { started: true } });
    expect(holders.runtime.reindex).toHaveBeenCalledWith({
      runtime_id: "rt-9",
      force: true,
      confirm_full_reindex: false,
    });
    expect(broadcast).toHaveBeenCalledWith("fold.runtime.updated", {
      action: "reindex",
      runtime_id: "rt-9",
    });
  });

  it("passes the named files through fold.runtime.retry_unindexed and validates them", async () => {
    const missing = await drive("fold.runtime.retry_unindexed", {});
    expect(missing.ok).toBe(false);
    expect(missing.payload).toMatchObject({ error: "runtime_id_required" });

    const notAList = await drive("fold.runtime.retry_unindexed", { runtime_id: "rt-1", paths: "a.md" });
    expect(notAList.payload).toMatchObject({ error: "invalid_paths" });

    const blank = await drive("fold.runtime.retry_unindexed", { runtime_id: "rt-1", paths: ["a.md", "  "] });
    expect(blank.payload).toMatchObject({ error: "invalid_paths" });

    const broadcast = vi.fn();
    holders.runtime.retryUnindexed.mockResolvedValue({ mode: "files", job_id: "job-1" });
    const ok = await drive(
      "fold.runtime.retry_unindexed",
      { runtime_id: " rt-9 ", paths: [" exports/a.json "] },
      { broadcast },
    );
    expect(ok).toEqual({ ok: true, payload: { mode: "files", job_id: "job-1" } });
    expect(holders.runtime.retryUnindexed).toHaveBeenCalledWith({
      runtime_id: "rt-9",
      paths: ["exports/a.json"],
    });
    expect(broadcast).toHaveBeenCalledWith("fold.runtime.updated", {
      action: "retry_unindexed",
      runtime_id: "rt-9",
    });
  });

  it("omits paths entirely when none were given, so the service reindexes the project", async () => {
    holders.runtime.retryUnindexed.mockResolvedValue({ mode: "project", job_id: "job-2" });
    await drive("fold.runtime.retry_unindexed", { runtime_id: "rt-9" });
    expect(holders.runtime.retryUnindexed).toHaveBeenCalledWith({ runtime_id: "rt-9", paths: undefined });
  });

  it("adds the unindexed block to fold.stats without touching any existing field", async () => {
    holders.manager.foldGetStats.mockResolvedValue({ total_memories: 42, files_skipped: 5 });
    const call = await drive("fold.stats", { workspaceId: "ws-1" });
    expect(call).toEqual({
      ok: true,
      // Null, not absent: no sweep has covered this workspace's project in this
      // process, which is not the same as "nothing is unindexed".
      payload: { total_memories: 42, files_skipped: 5, unindexed: null },
    });
  });

  it("surfaces a typed runtime error with its details through the shared mapper", async () => {
    holders.runtime.usage.mockRejectedValue(
      new FoldRuntimeServiceError("runtime_not_found", "No such runtime.", { runtime_id: "rt-x" }),
    );
    const call = await drive("fold.runtime.usage", {});
    expect(call).toEqual({
      ok: false,
      payload: {
        error: "runtime_not_found",
        message: "No such runtime.",
        details: { runtime_id: "rt-x" },
      },
    });
  });
});
