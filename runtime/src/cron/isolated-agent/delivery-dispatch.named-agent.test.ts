import { describe, expect, it, vi } from "vitest";
import { matchesMessagingToolDeliveryTarget } from "./delivery-dispatch.js";

// Mock the announce flow dependencies to test the fallback behavior.
vi.mock("../../agents/subagent-announce.js", () => ({
  runSubagentAnnounceFlow: vi.fn(),
}));
// Partial mock: this graph also needs listSubagentRunsForController and
// friends, and a wholesale replacement drops them, failing the file at load.
vi.mock("../../agents/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagent-registry.js")>()),
  countActiveDescendantRunsSince: vi.fn().mockReturnValue(0),
}));

describe("matchesMessagingToolDeliveryTarget", () => {
  it("matches when channel and to agree", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "telegram", to: "123456" },
        { channel: "telegram", to: "123456" },
      ),
    ).toBe(true);
  });

  it("rejects when channel differs", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "whatsapp", to: "123456" },
        { channel: "telegram", to: "123456" },
      ),
    ).toBe(false);
  });

  it("rejects when to is missing from delivery", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "telegram", to: "123456" },
        { channel: "telegram", to: undefined },
      ),
    ).toBe(false);
  });

  it("rejects when channel is missing from delivery", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "telegram", to: "123456" },
        { channel: undefined, to: "123456" },
      ),
    ).toBe(false);
  });

  it("strips :topic:NNN suffix from target.to before comparing", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "telegram", to: "-1003597428309:topic:462" },
        { channel: "telegram", to: "-1003597428309" },
      ),
    ).toBe(true);
  });

  it("matches when provider is 'message' (generic)", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "message", to: "123456" },
        { channel: "telegram", to: "123456" },
      ),
    ).toBe(true);
  });

  it("rejects when accountIds differ", () => {
    expect(
      matchesMessagingToolDeliveryTarget(
        { provider: "telegram", to: "123456", accountId: "bot-a" },
        { channel: "telegram", to: "123456", accountId: "bot-b" },
      ),
    ).toBe(false);
  });
});

describe("resolveCronDeliveryBestEffort", () => {
  // Import dynamically to avoid top-level side effects
  it("returns false by default (no bestEffort set)", async () => {
    const { resolveCronDeliveryBestEffort } = await import("./delivery-dispatch.js");
    const job = { delivery: {}, payload: { kind: "agentTurn" } } as never;
    expect(resolveCronDeliveryBestEffort(job)).toBe(false);
  });

  it("returns true when delivery.bestEffort is true", async () => {
    const { resolveCronDeliveryBestEffort } = await import("./delivery-dispatch.js");
    const job = { delivery: { bestEffort: true }, payload: { kind: "agentTurn" } } as never;
    expect(resolveCronDeliveryBestEffort(job)).toBe(true);
  });

  it("returns true when payload.bestEffortDeliver is true and no delivery.bestEffort", async () => {
    const { resolveCronDeliveryBestEffort } = await import("./delivery-dispatch.js");
    const job = {
      delivery: {},
      payload: { kind: "agentTurn", bestEffortDeliver: true },
    } as never;
    expect(resolveCronDeliveryBestEffort(job)).toBe(true);
  });

  it("lets explicit delivery.bestEffort=false override legacy payload bestEffortDeliver=true", async () => {
    const { resolveCronDeliveryBestEffort } = await import("./delivery-dispatch.js");
    const job = {
      delivery: { bestEffort: false },
      payload: { kind: "agentTurn", bestEffortDeliver: true },
    } as never;
    expect(resolveCronDeliveryBestEffort(job)).toBe(false);
  });
});

describe("resolveCronDeliverWhenQuiet", () => {
  const makeJob = (delivery: Record<string, unknown>) =>
    ({ delivery, payload: { kind: "agentTurn" } }) as never;

  it("defaults to delivering for a scheduled cron job", async () => {
    const { resolveCronDeliverWhenQuiet } = await import("./delivery-dispatch.js");
    expect(resolveCronDeliverWhenQuiet(makeJob({ mode: "announce" }), "cron-owned")).toBe(true);
  });

  it("defaults to suppressing for a hook-triggered shared run", async () => {
    const { resolveCronDeliverWhenQuiet } = await import("./delivery-dispatch.js");
    expect(resolveCronDeliverWhenQuiet(makeJob({ mode: "announce" }), "shared")).toBe(false);
  });

  it("honours an explicit opt-out on a scheduled job", async () => {
    const { resolveCronDeliverWhenQuiet } = await import("./delivery-dispatch.js");
    expect(
      resolveCronDeliverWhenQuiet(
        makeJob({ mode: "announce", deliverWhenQuiet: false }),
        "cron-owned",
      ),
    ).toBe(false);
  });

  it("honours an explicit opt-in on a shared run", async () => {
    const { resolveCronDeliverWhenQuiet } = await import("./delivery-dispatch.js");
    expect(
      resolveCronDeliverWhenQuiet(makeJob({ mode: "announce", deliverWhenQuiet: true }), "shared"),
    ).toBe(true);
  });

  it("ignores a non-boolean flag from an older store", async () => {
    const { resolveCronDeliverWhenQuiet } = await import("./delivery-dispatch.js");
    expect(
      resolveCronDeliverWhenQuiet(
        makeJob({ mode: "announce", deliverWhenQuiet: "yes" }),
        "cron-owned",
      ),
    ).toBe(true);
  });
});
