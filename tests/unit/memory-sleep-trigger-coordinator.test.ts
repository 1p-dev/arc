import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  trigger: vi.fn(),
}));

vi.mock("../../easyclaw/src/engram/coordinator-bridge.js", () => ({
  readCoordinatedMemoryState: vi.fn(),
  readCoordinatedMemoryStates: vi.fn(),
  readCoordinatedMemorySettings: vi.fn(),
  triggerCoordinatedSleep: bridge.trigger,
  writeCoordinatedMemorySettings: vi.fn(),
}));

vi.mock("../../easyclaw/src/knowledge/memory-systems.js", () => ({
  contractFilesPresent: vi.fn(() => true),
  countInboxFiles: vi.fn(() => 2),
  deleteMemorySystem: vi.fn(),
  getMemorySystem: vi.fn(),
  getMemorySystemDetail: vi.fn(),
  listMemorySystems: vi.fn(() => []),
  parseAccessJson: vi.fn(),
  registerMemorySystem: vi.fn(),
  scanForMemorySystems: vi.fn(() => []),
  updateAccessJson: vi.fn(),
}));

vi.mock("../../easyclaw/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: vi.fn(),
}));

import { createMemorySystemSleepTriggerTool } from "../../easyclaw/src/knowledge/memory-system-manage.js";

describe("memory_system_sleep_trigger coordinator delegation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.trigger.mockResolvedValue({
      queueId: "queue-1",
      slug: "work",
      status: "queued",
      queuedAt: 123,
      sessionKey: null,
    });
  });

  it("queues the Memory Space through the gateway coordinator", async () => {
    const tool = createMemorySystemSleepTriggerTool();

    const response = await tool.execute("call-1", { slug: "work" });

    expect(response).toMatchObject({
      status: "ok",
      result: { queueId: "queue-1", status: "queued" },
    });
    expect(bridge.trigger).toHaveBeenCalledWith("work");
  });

  it("returns the coordinator failure without starting a plugin run", async () => {
    bridge.trigger.mockRejectedValue(new Error("memory system not found: nope"));
    const tool = createMemorySystemSleepTriggerTool();

    const response = await tool.execute("call-2", { slug: "nope" });

    expect(response).toMatchObject({
      status: "error",
      error: "sleep_failed",
      message: "memory system not found: nope",
    });
  });
});
