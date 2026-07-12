import { describe, expect, it } from "vitest";

import {
  setupCronServiceSuite,
  withCronServiceForTest,
} from "./service.test-harness.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-backup-restore-",
  baseTimeIso: "2026-07-12T08:00:00.000Z",
});
describe("CronService portable backup restore", () => {
  it("preserves a stable id, validates through create, and recomputes ephemeral state", async () => {
    await withCronServiceForTest(
      { makeStorePath, logger, cronEnabled: true },
      async ({ cron }) => {
        const source = await cron.add({
          name: "Portable reminder",
          enabled: true,
          schedule: { kind: "cron", expr: "0 9 * * 1", tz: "UTC" },
          sessionTarget: "main",
          wakeMode: "now",
          payload: { kind: "systemEvent", text: "Review the project" },
        });
        await cron.remove(source.id);
        const portable = {
          ...structuredClone(source),
          id: "stable-restored-id",
          state: { nextRunAtMs: 1, runningAtMs: 2, attemptCount: 4 },
        };

        const restored = await cron.restorePortable(portable, { overwrite: false });
        expect(restored.id).toBe("stable-restored-id");
        expect(restored.state).toMatchObject({ attemptCount: 4 });
        expect(restored.state.runningAtMs).toBeUndefined();
        expect(restored.state.nextRunAtMs).not.toBe(1);
        await expect(cron.restorePortable(portable, { overwrite: false }))
          .rejects.toThrow("already exists");

        const updated = await cron.restorePortable(
          { ...portable, name: "Updated portable reminder" },
          { overwrite: true },
        );
        expect(updated.name).toBe("Updated portable reminder");
        expect((await cron.list({ includeDisabled: true })).filter((job) => job.id === portable.id))
          .toHaveLength(1);
      },
    );
  });
});
