import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  applySettings: vi.fn(),
  getStates: vi.fn(),
  trigger: vi.fn(),
  updateSettings: vi.fn(),
  deleteMemory: vi.fn(),
  writeSettings: vi.fn(),
}));

vi.mock("easy/plugin-sdk/engram", () => ({}));

vi.mock("../../easyclaw/src/knowledge/memory-systems.js", () => ({
  applySettingsToRow: mocks.applySettings,
  getMemorySystem: vi.fn((slug: string) => slug === "main-memory"
    ? { slug, system_root: "Z:/memory/main" }
    : null),
  readSettings: vi.fn(() => ({
    sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
    memory_write_skill: "memory-style-agent-history",
    zones: [{ path: "inbox", policy: "curated" }],
    space_kind: "agent",
    owner_agent_id: "main",
  })),
  writeSettings: mocks.writeSettings,
}));

import {
  configureEngramCoordinatorClient,
  deleteCoordinatedMemory,
  readCoordinatedMemoryState,
  readCoordinatedMemorySettings,
  triggerCoordinatedSleep,
  writeCoordinatedMemorySettings,
} from "../../plugin/src/engram-coordinator-bridge.js";

describe("Engram coordinator bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureEngramCoordinatorClient({
      getMemoryStates: mocks.getStates,
      triggerSleep: mocks.trigger,
      updateMemorySettings: mocks.updateSettings,
      deleteMemory: mocks.deleteMemory,
    });
    mocks.getStates.mockResolvedValue([{
      settings: {
        slug: "main-memory",
        sleepEnabled: false,
        thresholdFiles: 25,
        thresholdMinutes: 240,
        lastSleepAt: "2026-07-20T10:00:00.000Z",
        lastStartedAt: "2026-07-20T09:00:00.000Z",
        faultAt: "2026-07-21T08:00:00.000Z",
        faultReason: "The inbox could not be cleared.",
      },
      queue: {
        id: "queue-1",
        triggerKind: "automatic",
        reason: "files",
        status: "running",
        queuedAt: 100,
        notBeforeAt: 100,
        startedAt: 200,
        sessionKey: "agent:engram:sleep:main-memory:queue-1",
        agentRunId: "run-1",
      },
    }]);
    mocks.updateSettings.mockResolvedValue({
      slug: "main-memory",
      sleepEnabled: true,
      thresholdFiles: 15,
      thresholdMinutes: 120,
    });
    mocks.trigger.mockResolvedValue({
      queueId: "queue-1",
      slug: "main-memory",
      status: "queued",
      queuedAt: 123,
      sessionKey: null,
    });
  });

  it("overlays coordinator-owned sleep values on the Memory Space contract", async () => {
    await expect(readCoordinatedMemorySettings("main-memory")).resolves.toEqual({
      sleep: { enabled: false, threshold_files: 25, threshold_minutes: 240 },
      memory_write_skill: "memory-style-agent-history",
      zones: [{ path: "inbox", policy: "curated" }],
      space_kind: "agent",
      owner_agent_id: "main",
    });
  });

  it("surfaces coordinator-owned fault state for legacy dashboard responses", async () => {
    await expect(readCoordinatedMemoryState("main-memory")).resolves.toMatchObject({
      coordinator: {
        lastSleepAt: "2026-07-20T10:00:00.000Z",
        faultAt: "2026-07-21T08:00:00.000Z",
        faultReason: "The inbox could not be cleared.",
      },
      queue: {
        status: "running",
        sessionKey: "agent:engram:sleep:main-memory:queue-1",
      },
    });
  });

  it("writes non-sleep contract settings, preserves inert metadata and delegates sleep settings", async () => {
    const settings = await writeCoordinatedMemorySettings("main-memory", {
      sleep: { enabled: true, threshold_files: 15, threshold_minutes: 120 },
      memory_write_skill: "memory-style-notebook",
      zones: null,
      space_kind: "shared",
      owner_agent_id: null,
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith("main-memory", {
      sleepEnabled: true,
      thresholdFiles: 15,
      thresholdMinutes: 120,
    });
    expect(mocks.writeSettings).toHaveBeenNthCalledWith(1, "Z:/memory/main", {
      sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
      memory_write_skill: "memory-style-agent-history",
      zones: [{ path: "inbox", policy: "curated" }],
      space_kind: "agent",
      owner_agent_id: "main",
    });
    expect(mocks.writeSettings).toHaveBeenNthCalledWith(2, "Z:/memory/main", settings);
    expect(settings.sleep).toEqual({
      enabled: true,
      threshold_files: 15,
      threshold_minutes: 120,
    });
    expect(settings.memory_write_skill).toBe("memory-style-agent-history");
    expect(mocks.applySettings).toHaveBeenCalledWith("main-memory");
  });

  it("routes manual runs through the coordinator queue", async () => {
    await expect(triggerCoordinatedSleep("main-memory")).resolves.toMatchObject({
      queueId: "queue-1",
      status: "queued",
    });
    expect(mocks.trigger).toHaveBeenCalledWith({ slug: "main-memory" });
  });

  it("removes the Memory Space from the coordinator on deletion", async () => {
    // Was "disables Sleep through the coordinator before Memory Space deletion".
    // #643 replaced that half-measure: disabling sleep left the coordinator's
    // `engram_memory_settings` row in place for ever. The intent of the
    // assertion is unchanged -- deletion goes through the coordinator client and
    // must not write the Space's local settings file -- but the coordinator is
    // now asked to delete the row rather than merely to stop scheduling it.
    mocks.deleteMemory.mockResolvedValue({
      slug: "main-memory",
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    });

    await expect(deleteCoordinatedMemory("main-memory")).resolves.toMatchObject({
      memorySettingsDeleted: true,
    });

    expect(mocks.deleteMemory).toHaveBeenCalledWith("main-memory");
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.writeSettings).not.toHaveBeenCalled();
  });
});
