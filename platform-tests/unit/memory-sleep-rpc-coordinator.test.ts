import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  countInboxFiles: vi.fn(),
  deleteMemorySystem: vi.fn(),
  deleteCoordinated: vi.fn(),
  getMemorySystem: vi.fn(),
  getMemorySystemDetail: vi.fn(),
  readState: vi.fn(),
  readStates: vi.fn(),
  trigger: vi.fn(),
}));

vi.mock("../../runtime/src/engram/coordinator-bridge.js", () => ({
  deleteCoordinatedMemory: mocks.deleteCoordinated,
  readCoordinatedMemoryState: mocks.readState,
  readCoordinatedMemoryStates: mocks.readStates,
  readCoordinatedMemorySettings: vi.fn(),
  triggerCoordinatedSleep: mocks.trigger,
  writeCoordinatedMemorySettings: vi.fn(),
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({
  countInboxFiles: mocks.countInboxFiles,
  deleteMemorySystem: mocks.deleteMemorySystem,
  getMemorySystem: mocks.getMemorySystem,
  getMemorySystemDetail: mocks.getMemorySystemDetail,
  listMemorySystems: vi.fn(() => []),
  listTrashedMemorySystems: vi.fn(() => []),
  parseAccessJson: vi.fn(),
  registerMemorySystem: vi.fn(),
  resolveTrashedMemorySystemPath: vi.fn(),
  scanForMemorySystems: vi.fn(() => []),
  setMemorySystemTitle: vi.fn(),
  updateAccessJson: vi.fn(),
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: vi.fn(),
}));

import { memorySystemsHandlers } from "../../runtime/src/gateway/server-methods/memory-systems.js";

describe("Memory sleep RPC coordinator delegation", () => {
  const handlers = new Map<string, (input: any) => Promise<void>>();

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    mocks.deleteMemorySystem.mockReturnValue(true);
    mocks.deleteCoordinated.mockResolvedValue({
      slug: "work",
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    });
    mocks.getMemorySystem.mockReturnValue({
      slug: "work",
      system_root: "Z:/memory/work",
      workspace_path: "Z:/memory",
    });
    mocks.getMemorySystemDetail.mockReturnValue({
      slug: "work",
      system_root: "Z:/memory/work",
      workspace_path: "Z:/memory",
    });
    mocks.countInboxFiles.mockReturnValue(2);
    mocks.readState.mockResolvedValue({
      settings: { sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 } },
      coordinator: {
        lastSleepAt: null,
        lastStartedAt: "2026-07-21T10:00:00.000Z",
        faultAt: null,
        faultReason: null,
      },
      queue: {
        status: "running",
        sessionKey: "agent:engram:sleep:work:queue-1",
      },
    });
    mocks.readStates.mockResolvedValue(new Map());
    mocks.trigger.mockResolvedValue({
      queueId: "queue-1",
      slug: "work",
      status: "queued",
      queuedAt: 123,
      sessionKey: null,
    });
    // A core handler table now, not a plugin registrar: copy it in.
    for (const [name, handler] of Object.entries(memorySystemsHandlers)) {
      handlers.set(name, handler as (input: any) => Promise<void>);
    }
  });

  async function request(name: string, params: Record<string, unknown>) {
    let response: { ok: boolean; payload: any } | undefined;
    await handlers.get(name)!({
      params,
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    });
    return response!;
  }

  it("queues a named Memory Space through the gateway coordinator", async () => {
    await expect(request("memory_systems.sleep_trigger", { slug: "work" })).resolves.toEqual({
      ok: true,
      payload: {
        ok: true,
        result: expect.objectContaining({ queueId: "queue-1", status: "queued" }),
      },
    });
    expect(mocks.trigger).toHaveBeenCalledWith("work");
  });

  it("returns the coordinator queue state for Memory Space detail", async () => {
    await expect(request("memory_systems.get", { slug: "work" })).resolves.toMatchObject({
      ok: true,
      payload: {
        sleep_running: true,
        sleep_queue_status: "running",
        sleep_session_key: "agent:engram:sleep:work:queue-1",
      },
    });
  });

  // verify-44: the refusal answered a bare `missing slug` -- a field fragment,
  // not a sentence -- back when a refusal's message went nowhere. The code is
  // unchanged; the sentence is what an operator reads now.
  it("refuses a call that names no Memory Space, keeping the code", async () => {
    await expect(request("memory_systems.get", {})).resolves.toEqual({
      ok: false,
      payload: { error: "missing slug", message: "slug is required." },
    });
  });

  it("removes the coordinator row before unregistering a Memory Space", async () => {
    // Was "drains Sleep through the coordinator before unregistering". #643
    // replaced the drain with a real delete, because disabling sleep left the
    // coordinator's `engram_memory_settings` row behind for ever. The assertion
    // that matters is unchanged and is still the ORDER: the coordinator is dealt
    // with while the registry row that locates the Space still resolves.
    // `fold_project` / `fold_project_deleted` joined the payload with the
    // 2026-09-04 ruling that a delete must ask about the Space's Fold index.
    // Both are null here: this fixture's row is unbound, so there was nothing
    // to ask about and nothing to report.
    await expect(request("memory_systems.delete", { slug: "work" })).resolves.toEqual({
      ok: true,
      payload: { ok: true, trashed_to: null, fold_project: null, fold_project_deleted: null },
    });

    expect(mocks.deleteCoordinated).toHaveBeenCalledWith("work");
    expect(mocks.deleteMemorySystem).toHaveBeenCalledWith("work");
    expect(mocks.deleteCoordinated.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteMemorySystem.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the Memory Space registered when the coordinator delete fails", async () => {
    mocks.deleteCoordinated.mockRejectedValue(new Error("engram_memory_space_not_found"));

    // Fail closed: a Space you can retry deleting beats a coordinator row that
    // nothing can ever remove. The message now names the retry (#643) rather
    // than surfacing the bare cause, so assert both halves.
    const result = (await request("memory_systems.delete", { slug: "work" })) as {
      ok: boolean;
      payload: { message: string };
    };
    expect(result.ok).toBe(false);
    expect(result.payload.message).toContain(
      "coordinator unreachable; the Space was not unregistered, delete again when the gateway is up",
    );
    expect(result.payload.message).toContain("engram_memory_space_not_found");
    expect(mocks.deleteMemorySystem).not.toHaveBeenCalled();
  });
});
