import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  countInboxFiles: vi.fn(),
  deleteMemorySystem: vi.fn(),
  disableForDeletion: vi.fn(),
  getMemorySystem: vi.fn(),
  getMemorySystemDetail: vi.fn(),
  readState: vi.fn(),
  readStates: vi.fn(),
  trigger: vi.fn(),
}));

vi.mock("../../plugin/src/engram-coordinator-bridge.js", () => ({
  disableCoordinatedSleepForDeletion: mocks.disableForDeletion,
  readCoordinatedMemoryState: mocks.readState,
  readCoordinatedMemoryStates: mocks.readStates,
  readCoordinatedMemorySettings: vi.fn(),
  triggerCoordinatedSleep: mocks.trigger,
  writeCoordinatedMemorySettings: vi.fn(),
}));

vi.mock("../../plugin/src/memory-systems.js", () => ({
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

vi.mock("../../plugin/src/events/publishers.js", () => ({
  emitMemorySystemsUpdated: vi.fn(),
}));

import { registerMemorySystemsRpcs } from "../../plugin/src/rpc/memory-systems.js";

describe("Memory sleep RPC coordinator delegation", () => {
  const handlers = new Map<string, (input: any) => Promise<void>>();

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    mocks.deleteMemorySystem.mockReturnValue(true);
    mocks.disableForDeletion.mockResolvedValue({
      slug: "work",
      sleepEnabled: false,
      thresholdFiles: 10,
      thresholdMinutes: 60,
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
    registerMemorySystemsRpcs({
      logger: { info: vi.fn(), warn: vi.fn() },
      registerGatewayMethod(name: string, handler: (input: any) => Promise<void>) {
        handlers.set(name, handler);
      },
    } as any);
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

  it("drains Sleep through the coordinator before unregistering a Memory Space", async () => {
    await expect(request("memory_systems.delete", { slug: "work" })).resolves.toEqual({
      ok: true,
      payload: { ok: true, trashed_to: null },
    });

    expect(mocks.disableForDeletion).toHaveBeenCalledWith("work");
    expect(mocks.deleteMemorySystem).toHaveBeenCalledWith("work");
    expect(mocks.disableForDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteMemorySystem.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the Memory Space registered when the coordinator drain fails", async () => {
    mocks.disableForDeletion.mockRejectedValue(new Error("engram_memory_space_not_found"));

    await expect(request("memory_systems.delete", { slug: "work" })).resolves.toEqual({
      ok: false,
      payload: { message: "engram_memory_space_not_found" },
    });
    expect(mocks.deleteMemorySystem).not.toHaveBeenCalled();
  });
});
