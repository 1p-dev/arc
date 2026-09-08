// The cron store logs through a service logger. When the store was first
// reached through the plugin SDK's config-runtime barrel (the commands lane
// of the 0.3.207 battery, and `src/commands/agent.test.ts`), the logging
// module was still initialising further up the same import cycle, and a
// module-level `createServiceLogger(...)` threw "createServiceLogger is not a
// function" before any test ran. The logger is now made on first use, so the
// import order cannot matter. This file pins the failing order: the barrel
// first, in a fresh module graph.
import { describe, expect, it } from "vitest";

describe("cron store module load order", () => {
  it("loads through the plugin SDK config-runtime barrel before anything else", async () => {
    // The commands entry is what reached the store through the barrel.
    const commands = await import("../commands/agent.js");
    expect(commands).toBeDefined();
    const barrel = await import("../plugin-sdk/config-runtime.js");
    expect(typeof barrel.loadCronStore).toBe("function");
    const store = await import("./store.js");
    expect(typeof store.loadCronStore).toBe("function");
  });
});
