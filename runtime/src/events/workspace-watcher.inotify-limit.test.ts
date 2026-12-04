import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildWatcherHealthSummary } from "./watcher-health.js";
import {
  RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS,
  checkInotifyQueueLimitWarning,
  readLinuxInotifyQueueLimit,
  startWorkspaceWatcher,
} from "./workspace-watcher.js";

const fakes = vi.hoisted(() => ({
  base: "/srv/test-inotify-workspaces",
  workspaceList: vi.fn(),
}));

vi.mock("../workspaces/files.js", () => ({
  resolveWorkspaceBase: () => fakes.base,
}));

vi.mock("../workspaces/manager.js", () => ({
  workspaceList: () => fakes.workspaceList(),
  workspaceGet: vi.fn().mockResolvedValue(null),
}));

vi.mock("../infra/domain-events/bus.js", () => ({
  subscribeDomainEvents: () => () => {},
}));

vi.mock("../infra/domain-events/publishers.js", () => ({
  emitWorkspaceFilesUpdated: vi.fn(),
}));

vi.mock("../jobs/store/jobs.js", () => ({
  updatePlanTimestampForWorkspace: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./fold-change-notifier.js", () => ({
  createFoldChangeNotifier: () => ({
    recordChange: vi.fn(),
    recordRemoval: vi.fn(),
    recordMemorySystemChange: vi.fn(),
    recordMemorySystemRemoval: vi.fn(),
    stop: vi.fn(),
    stats: () => ({ pendingWorkspaces: 0, totalPendingFiles: 0, flushCount: 0 }),
  }),
}));

describe("Linux fs.inotify.max_queued_events startup check (T-1203)", () => {
  let tmp = "";

  beforeEach(() => {
    fakes.workspaceList.mockReset();
    fakes.workspaceList.mockResolvedValue([]);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inotify-limit-"));
  });

  afterEach(() => {
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
      tmp = "";
    }
  });

  it("reads integer values from procfs-style files on Linux and stays quiet otherwise", () => {
    const lowFile = path.join(tmp, "low");
    const okFile = path.join(tmp, "ok");
    const badFile = path.join(tmp, "bad");
    fs.writeFileSync(lowFile, "16384\n");
    fs.writeFileSync(okFile, "262144\n");
    fs.writeFileSync(badFile, "not-a-number\n");

    expect(readLinuxInotifyQueueLimit({ platform: "linux", filePath: lowFile })).toBe(16_384);
    expect(readLinuxInotifyQueueLimit({ platform: "linux", filePath: okFile })).toBe(262_144);
    expect(readLinuxInotifyQueueLimit({ platform: "linux", filePath: badFile })).toBeNull();
    expect(readLinuxInotifyQueueLimit({ platform: "linux", filePath: path.join(tmp, "missing") })).toBeNull();
    expect(readLinuxInotifyQueueLimit({ platform: "darwin", filePath: lowFile })).toBeNull();
    expect(readLinuxInotifyQueueLimit({ platform: "win32", filePath: lowFile })).toBeNull();
  });

  it("returns a warning object only when limit is below 262,144", () => {
    expect(checkInotifyQueueLimitWarning(null)).toBeUndefined();
    expect(checkInotifyQueueLimitWarning(RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS)).toBeUndefined();
    expect(checkInotifyQueueLimitWarning(524_288)).toBeUndefined();

    expect(checkInotifyQueueLimitWarning(65_536)).toMatchObject({ current: 65_536, recommended: 262_144 });

    const boundary = checkInotifyQueueLimitWarning(262_143);
    expect(boundary).toMatchObject({ current: 262_143, recommended: 262_144 });
    expect(boundary?.reason).toContain("262143");
    expect(boundary?.reason).toContain("262144");
    expect(boundary?.reason).toContain("missed until a restart");
  });

  it("logs one warning and exposes inotifyQueueLimitLow on HealthSummary.watcher when below 262,144", () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const handle = startWorkspaceWatcher(logger as never, {
      snapshotDir: null,
      readInotifyMaxQueuedEvents: () => 16_384,
    });
    try {
      const warnings = logger.warn.mock.calls.map((c) => String(c[0]));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("16384");
      expect(warnings[0]).toContain("sysctl -w fs.inotify.max_queued_events=262144");
      expect(warnings[0]).toContain("missed until a restart");

      const health = buildWatcherHealthSummary(handle.stats());
      expect(health?.inotifyQueueLimitLow).toEqual({
        current: 16_384,
        recommended: 262_144,
        reason:
          "fs.inotify.max_queued_events is 16384 (recommended >= 262144); file changes during large bursts can be missed until a restart.",
      });
    } finally {
      handle.stop();
    }
  });

  it("stays quiet when max_queued_events is >= 262,144 or unreadable", () => {
    for (const value of [262_144, 524_288, null]) {
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const handle = startWorkspaceWatcher(logger as never, {
        snapshotDir: null,
        readInotifyMaxQueuedEvents: () => value,
      });
      try {
        expect(logger.warn).not.toHaveBeenCalled();
        expect(handle.stats().inotifyQueueLimitLow).toBeUndefined();
        expect(buildWatcherHealthSummary(handle.stats())?.inotifyQueueLimitLow).toBeUndefined();
      } finally {
        handle.stop();
      }
    }
  });
});
