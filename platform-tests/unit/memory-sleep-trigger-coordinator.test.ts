import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  trigger: vi.fn(),
}));

vi.mock("../../runtime/src/engram/coordinator-bridge.js", () => ({
  readCoordinatedMemoryState: vi.fn(),
  readCoordinatedMemoryStates: vi.fn(),
  readCoordinatedMemorySettings: vi.fn(),
  triggerCoordinatedSleep: bridge.trigger,
  writeCoordinatedMemorySettings: vi.fn(),
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({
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

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: vi.fn(),
}));

import { createMemorySystemSleepTriggerTool } from "../../runtime/src/knowledge/memory-system-manage.js";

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

  it("explains in its description that triggering does not lift a per-Space cooldown pause", () => {
    const tool = createMemorySystemSleepTriggerTool();

    expect(tool.description).toContain("permanent fault switched sleep off");
    expect(tool.description).toMatch(/does not lift a per-Space.*cooldown/i);
    expect(tool.description).toContain("Dashboard or Engram Settings");
  });

  it("preserves the per-Space cooldown deadline and resume guidance when the coordinator refuses a trigger", async () => {
    const cooldownMessage =
      'engram_memory_space_cooldown: Sleep for Memory Space "work" is paused until 2026-12-26T06:38:00.000Z after completion/completion_no_progress. Triggering sleep does not lift a per-Space cooldown; wait for the pause to expire or have the operator resume this Memory Space on the Dashboard or Engram Settings.';
    bridge.trigger.mockRejectedValue(new Error(cooldownMessage));
    const tool = createMemorySystemSleepTriggerTool();

    const response = await tool.execute("call-3", { slug: "work" });

    expect(response).toMatchObject({
      status: "error",
      error: "sleep_failed",
      message: cooldownMessage,
    });
  });
});
