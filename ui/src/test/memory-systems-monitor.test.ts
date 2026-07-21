import { describe, expect, it } from "vitest";

import { MemorySystemsMonitor } from "@/monitors/memory-systems";

class MockGateway {
  status = "connected";

  async request(method: string) {
    expect(method).toBe("memory_systems.list");
    return {
      ok: true,
      payload: {
        systems: [],
        running_slug: "work",
        running_slugs: ["work", "travel"],
        running_since: "2026-07-20T12:00:00.000Z",
        running_session_key: "agent:engram:sleep:work:123",
      },
    };
  }

  onStatus() {
    return () => {};
  }

  on() {
    return () => {};
  }
}

describe("MemorySystemsMonitor", () => {
  it("retains the active sleep session from the list snapshot", async () => {
    const monitor = new MemorySystemsMonitor();
    monitor.start(new MockGateway() as never);

    await expect.poll(() => monitor.data).toMatchObject({
      systems: [],
      runningSlug: "work",
      runningSlugs: ["work", "travel"],
      runningSince: "2026-07-20T12:00:00.000Z",
      runningSessionKey: "agent:engram:sleep:work:123",
    });

    monitor.stop();
  });
});
