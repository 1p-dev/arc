import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemorySystemRow } from "./memory-systems.js";

const listInstanceMemorySpacesMock = vi.fn();
const readSettingsForSleepSyncMock = vi.fn();
const readSettingsForSleepAsyncMock = vi.fn();
const memorySpaceProjectAssociationsMock = vi.fn();
const getGlobalMemoryConnectionMock = vi.fn();

vi.mock("../memory-space-registry/registry.js", () => ({
  listInstanceMemorySpaces: (...args: unknown[]) => listInstanceMemorySpacesMock(...args),
}));

vi.mock("./memory-systems.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./memory-systems.js")>();
  return {
    ...actual,
    readSettingsForSleep: (...args: unknown[]) => readSettingsForSleepSyncMock(...args),
    readSettingsForSleepAsync: (...args: unknown[]) => readSettingsForSleepAsyncMock(...args),
  };
});

vi.mock("./memory-space-projects.js", () => ({
  memorySpaceProjectAssociations: (...args: unknown[]) => memorySpaceProjectAssociationsMock(...args),
}));

vi.mock("../projects/memory-connections.js", () => ({
  getGlobalMemoryConnection: (...args: unknown[]) => getGlobalMemoryConnectionMock(...args),
}));

const { createMemorySpaceProvider } = await import("./memory-space-provider.js");

function makeRow(index: number): MemorySystemRow {
  return {
    memory_id: `mem-${index}`,
    binding_version: 1,
    slug: `space-${index}`,
    title: `Space ${index}`,
    space_kind: "shared",
    owner_agent_id: null,
    audience: null,
    purpose: "notes",
    summary: null,
    categories: ["general"],
    system_root: `/tmp/fake-space-${index}`,
    workspace_path: `/tmp/fake-workspace-${index}`,
    threshold_files: 5,
    threshold_minutes: 60,
    last_sleep_at: null,
    last_sleep_started_at: null,
    sleep_fault_at: null,
    sleep_fault_reason: null,
    created_at: 1_700_000_000_000 + index,
  } as unknown as MemorySystemRow;
}

describe("createMemorySpaceProvider().listSpaces async sleep settings and slice yield", () => {
  beforeEach(() => {
    listInstanceMemorySpacesMock.mockReset();
    readSettingsForSleepSyncMock.mockReset();
    readSettingsForSleepAsyncMock.mockReset();
    memorySpaceProjectAssociationsMock.mockReset().mockReturnValue([]);
    getGlobalMemoryConnectionMock.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads sleep settings asynchronously without calling synchronous readSettingsForSleep", async () => {
    const spaces = [0, 1, 2].map((index) => ({ system: makeRow(index), provider: "fold-community" as const }));
    listInstanceMemorySpacesMock.mockReturnValue(spaces);
    readSettingsForSleepAsyncMock.mockImplementation(async (root: string) => {
      if (root.endsWith("-1")) {
        throw new Error("settings unreadable");
      }
      return {
        sleep: {
          enabled: true,
          threshold_files: 12,
          threshold_minutes: 30,
        },
      };
    });

    const provider = createMemorySpaceProvider();
    const descriptors = await provider.listSpaces();

    expect(descriptors).toHaveLength(3);
    expect(readSettingsForSleepSyncMock).toHaveBeenCalledTimes(0);
    expect(readSettingsForSleepAsyncMock).toHaveBeenCalledTimes(3);
    expect(descriptors[0]?.legacySleep).toMatchObject({
      enabled: true,
      thresholdFiles: 12,
      thresholdMinutes: 30,
    });
    expect(descriptors[1]?.legacySleep).toMatchObject({
      enabled: false,
      thresholdFiles: 5,
      thresholdMinutes: 60,
      faultReason: "settings unreadable",
    });
  });

  it("yields via setImmediate when a slice reaches 16 ms", async () => {
    const spaces = [0, 1, 2, 3].map((index) => ({ system: makeRow(index), provider: undefined }));
    listInstanceMemorySpacesMock.mockReturnValue(spaces);
    readSettingsForSleepAsyncMock.mockResolvedValue({
      sleep: { enabled: true, threshold_files: 5, threshold_minutes: 60 },
    });

    // Advance monotonic clock by 10 ms per check so index 2 triggers a yield after >=16 ms.
    let fakeNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      fakeNow += 10;
      return fakeNow;
    });
    const setImmediateSpy = vi.spyOn(globalThis, "setImmediate");

    const provider = createMemorySpaceProvider();
    const descriptors = await provider.listSpaces();

    expect(descriptors).toHaveLength(4);
    expect(readSettingsForSleepSyncMock).toHaveBeenCalledTimes(0);
    expect(readSettingsForSleepAsyncMock).toHaveBeenCalledTimes(4);
    expect(setImmediateSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
