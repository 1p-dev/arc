import { describe, expect, it } from "vitest";
import { createCronStoreHarness, createNoopLogger, withCronServiceForTest } from "./service.test-harness.js";

// The scheduled-task editor shows where a cron job with no timezone of its own
// runs, as the empty field's placeholder, instead of writing the browser's
// timezone into the job on save. It learns that timezone from cron.status.

const { makeStorePath } = createCronStoreHarness();

describe("cron.status", () => {
  it("reports the timezone a cron job with none of its own runs in", async () => {
    await withCronServiceForTest({ makeStorePath, logger: createNoopLogger(), cronEnabled: true }, async ({ cron }) => {
      const status = await cron.status();
      expect(status.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
  });
});
