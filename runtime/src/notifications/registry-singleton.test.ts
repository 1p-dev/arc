import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationChannel } from "./contract.js";

/**
 * The notification channel registry must be ONE process-wide singleton across
 * module graphs (e.g. runtime vs plugin jiti graph). Replacing
 * `resolveGlobalSingleton(Symbol.for(...))` with module-local state fails these
 * tests immediately.
 */

type RegistryModule = typeof import("./registry.js");

function stubChannel(id: string): NotificationChannel {
  return {
    id,
    declare: () => ({
      id,
      label: id,
      addressing: { kind: "self-registered", unit: "device" },
      payload: { content: "pointer-only", markdown: false },
      answering: { modes: ["open-item"] },
      canUpdate: false,
      navigation: { openItem: true, openChat: false, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async () => ({ ok: true }),
  };
}

let graphA: RegistryModule | undefined;
let graphB: RegistryModule | undefined;

afterEach(() => {
  graphA?.clearNotificationChannelsForTests();
  graphB?.clearNotificationChannelsForTests();
  graphA = undefined;
  graphB = undefined;
  vi.resetModules();
});

describe("notification channel registry cross-graph singleton", () => {
  it("shares registered channels and providers across independent module evaluations", async () => {
    vi.resetModules();
    graphA = await import("./registry.js");
    vi.resetModules();
    graphB = await import("./registry.js");

    // Guard the premise: Vitest actually evaluated registry.ts twice.
    expect(graphA).not.toBe(graphB);

    const direct = stubChannel("cross-graph-direct");
    graphA.registerNotificationChannel(direct);
    expect(graphB.getNotificationChannel("cross-graph-direct")).toBe(direct);
    expect(graphB.listNotificationChannels().map((ch) => ch.id)).toContain("cross-graph-direct");

    const dynamic = stubChannel("cross-graph-provider");
    const unregisterProvider = graphB.registerNotificationChannelProvider("cross-graph-test-provider", () => [dynamic]);
    expect(graphA.getNotificationChannel("cross-graph-provider")).toBe(dynamic);
    expect(graphA.listNotificationChannels().map((ch) => ch.id)).toContain("cross-graph-provider");

    expect(graphB.unregisterNotificationChannel("cross-graph-direct")).toBe(true);
    expect(graphA.getNotificationChannel("cross-graph-direct")).toBeNull();

    unregisterProvider();
    expect(graphA.getNotificationChannel("cross-graph-provider")).toBeNull();

    // Clearing in one graph clears state visible from the other.
    graphA.registerNotificationChannel(stubChannel("clear-check"));
    graphB.clearNotificationChannelsForTests();
    expect(graphA.listNotificationChannels()).toEqual([]);
  });
});
