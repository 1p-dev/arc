import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

// A page that opens or reloads while its chat compacts learns it from the
// activity snapshot (chat.activity; chat.history carries the same
// sessionActivity): `compacting`, and the episode's id, which the card the
// page draws is named by and the episode's chat.compaction.end will name.

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry: (key: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/activity-compaction/sessions.json",
    entry: undefined,
    canonicalKey: key,
  }),
}));

const { resolveChatActivitySnapshot } = await import("./chat.js");
const { markSessionCompacting, resetCompactingSessionsForTest } = await import("../session-activity.js");

const KEY = "agent:main:aa:compacting-on-open";

function context(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

afterEach(() => resetCompactingSessionsForTest());

describe("the activity snapshot of a chat that is compacting", () => {
  it("names the episode in flight, as compactionEpisodeId beside compacting", async () => {
    markSessionCompacting(KEY, true, Date.now(), "run-1:cache-call-abc");

    const snapshot = await resolveChatActivitySnapshot(KEY, context());

    expect(snapshot.activity).toMatchObject({ compacting: true, compactionEpisodeId: "run-1:cache-call-abc" });
    expect(snapshot.sessionActivity).toBe(snapshot.activity);
  });

  it("names none once the episode has ended", async () => {
    markSessionCompacting(KEY, true, Date.now(), "run-1:cache-call-abc");
    markSessionCompacting(KEY, false, Date.now(), "run-1:cache-call-abc");

    const snapshot = await resolveChatActivitySnapshot(KEY, context());

    expect(snapshot.activity.compacting).toBe(false);
    expect(snapshot.activity).not.toHaveProperty("compactionEpisodeId");
  });
});
