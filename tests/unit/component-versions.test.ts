import { beforeEach, describe, expect, it, vi } from "vitest";

// The component-versions block sits in the CACHEABLE shared system prefix. A
// slot that empties on a health blip and refills on the next good refresh
// rewrites that prefix twice, and Anthropic's tools -> system -> messages
// hierarchy then invalidates every message token behind it. On a long thread
// that is the difference between a cache read and a full rewrite. #631.

const sources = vi.hoisted(() => ({
  foldConfigured: true,
  foldHealth: async (): Promise<unknown> => ({ version: "0.5.50" }),
  searchStatus: async (): Promise<unknown> => ({ version: "0.3.174" }),
}));

vi.mock("../../plugin/src/tools/fold-manager.js", () => ({
  foldStatus: () => ({ configured: sources.foldConfigured }),
  foldHealth: () => sources.foldHealth(),
}));

vi.mock("../../plugin/src/events/search-indexer.js", () => ({
  getSearchIndexerStatus: () => sources.searchStatus(),
}));

vi.mock("../../plugin/src/build-info.js", () => ({
  getBuildInfo: () => ({ version: "0.0.0" }),
  readRawBuildInfoVersion: () => undefined,
}));

const { getComponentVersions, registerComponentVersionsRpc } =
  await import("../../plugin/src/component-versions.js");

/** Drive one refresh through the RPC, which awaits refreshAllAsync by design. */
async function refresh(): Promise<void> {
  let handler:
    | ((ctx: { respond: (ok: boolean, body: unknown) => void }) => Promise<void>)
    | undefined;
  registerComponentVersionsRpc({
    registerGatewayMethod: (_name: string, fn: typeof handler) => {
      handler = fn;
    },
  } as never);
  await handler?.({ respond: () => {} });
}

describe("component versions cache stability", () => {
  beforeEach(() => {
    sources.foldConfigured = true;
    sources.foldHealth = async () => ({ version: "0.5.50" });
    sources.searchStatus = async () => ({ version: "0.3.174" });
  });

  it("keeps the last good Fold version when a health check throws", async () => {
    await refresh();
    expect(getComponentVersions().fold).toBe("0.5.50");

    sources.foldHealth = async () => {
      throw new Error("econnreset");
    };
    await refresh();

    expect(getComponentVersions().fold).toBe("0.5.50");
  });

  it("keeps the last good Search version when a cold indexer answers without one", async () => {
    await refresh();
    expect(getComponentVersions().search).toBe("0.3.174");

    sources.searchStatus = async () => ({});
    await refresh();

    expect(getComponentVersions().search).toBe("0.3.174");
  });

  it("still adopts a genuinely new version", async () => {
    await refresh();
    sources.foldHealth = async () => ({ version: "0.5.51" });
    await refresh();

    expect(getComponentVersions().fold).toBe("0.5.51");
  });

  it("clears Fold only on the explicit not-configured signal", async () => {
    await refresh();
    expect(getComponentVersions().fold).toBe("0.5.50");

    sources.foldConfigured = false;
    await refresh();

    expect(getComponentVersions().fold).toBeUndefined();
  });
});
