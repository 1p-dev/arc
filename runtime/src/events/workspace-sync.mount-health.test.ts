import { describe, expect, it, vi } from "vitest";
import { createMountHealthReporter, type WorkspaceSyncOutcome } from "./workspace-sync.js";

function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

const FAILED: WorkspaceSyncOutcome = {
  mountId: "3b8f14d6-fe2e-490a-80b3-3185e93b4abf",
  status: "failed",
  error: "Google Workspace Drive runtime is unavailable",
};
const HEALTHY: WorkspaceSyncOutcome = { mountId: FAILED.mountId, status: "done" };

describe("createMountHealthReporter", () => {
  // mai carried `[workspace-sync] completed workspace=6e4d56a2-... mounts=1
  // failed=1` once a minute for 185 passes and never once said which mount or
  // why (2026-09-03).
  it("names the mount and the reason the first time a mount fails", () => {
    const logger = createLogger();
    createMountHealthReporter(logger).report("6e4d56a2", [FAILED]);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0]?.[0] as string;
    expect(line).toContain("workspace=6e4d56a2");
    expect(line).toContain(FAILED.mountId);
    expect(line).toContain("Google Workspace Drive runtime is unavailable");
  });

  it("stays silent while the same mount keeps failing for the same reason", () => {
    const logger = createLogger();
    const reporter = createMountHealthReporter(logger);
    for (let pass = 0; pass < 185; pass += 1) {
      reporter.report("6e4d56a2", [FAILED]);
    }

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("speaks again when the reason changes", () => {
    const logger = createLogger();
    const reporter = createMountHealthReporter(logger);
    reporter.report("6e4d56a2", [FAILED]);
    reporter.report("6e4d56a2", [{ ...FAILED, error: "remote_not_found" }]);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1]?.[0]).toContain("remote_not_found");
  });

  it("announces recovery once and then stays silent", () => {
    const logger = createLogger();
    const reporter = createMountHealthReporter(logger);
    reporter.report("6e4d56a2", [FAILED]);
    reporter.report("6e4d56a2", [HEALTHY]);
    reporter.report("6e4d56a2", [HEALTHY]);

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0]?.[0]).toContain("every mount healthy again workspace=6e4d56a2");
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  // A healthy workspace must not produce a line at all: the control that the
  // reporter is keyed on trouble and not merely on being called.
  it("says nothing at all while every mount is healthy", () => {
    const logger = createLogger();
    const reporter = createMountHealthReporter(logger);
    reporter.report("6e4d56a2", [HEALTHY]);
    reporter.report("6e4d56a2", [HEALTHY]);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("reports a skipped mount with the pacing reason the scheduler recorded", () => {
    const logger = createLogger();
    createMountHealthReporter(logger).report("6e4d56a2", [
      { mountId: FAILED.mountId, status: "skipped", error: "backing off after 4 consecutive failures" },
    ]);

    expect(logger.warn.mock.calls[0]?.[0]).toContain("skipped: backing off after 4 consecutive failures");
  });

  it("says so plainly when a failure carried no reason", () => {
    const logger = createLogger();
    createMountHealthReporter(logger).report("6e4d56a2", [{ mountId: FAILED.mountId, status: "failed" }]);

    expect(logger.warn.mock.calls[0]?.[0]).toContain("failed: no reason recorded");
  });

  // The reason is operator-visible, and an rclone error can quote the whole
  // configless Google Drive connection string, refresh token included.
  it("redacts a Google Drive connection string out of the reason", () => {
    const logger = createLogger();
    createMountHealthReporter(logger).report("6e4d56a2", [
      {
        mountId: FAILED.mountId,
        status: "failed",
        error: "rclone failed for :drive,scope='drive',token='{\"refresh_token\":\"1//not-a-real-token\"}':test",
      },
    ]);

    const line = logger.warn.mock.calls[0]?.[0] as string;
    expect(line).not.toContain("1//not-a-real-token");
    expect(line).toContain("<google-drive-connection>:");
  });

  it("keeps each workspace's verdict separate", () => {
    const logger = createLogger();
    const reporter = createMountHealthReporter(logger);
    reporter.report("6e4d56a2", [FAILED]);
    reporter.report("other-workspace", [FAILED]);

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
