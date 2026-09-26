import { describe, expect, it, vi } from "vitest";
import { createSettingsManager } from "./settings.js";
import type { UrbitSSEClient } from "./urbit/sse-client.js";

const SENTINEL = "SENTINEL-tlon-content";

const pendingApprovals = JSON.stringify([
  {
    id: "approval-1",
    type: "dm",
    requestingShip: "~sampel-palnet",
    timestamp: 1_700_000_000_000,
    messagePreview: `${SENTINEL} preview`,
    originalMessage: { messageText: `${SENTINEL} body` },
  },
]);

describe("tlon settings logging", () => {
  it("logs which settings loaded and changed, never their values", async () => {
    let onEvent: ((event: unknown) => void) | undefined;
    const api = {
      scry: vi.fn(async () => ({ all: { moltbot: { tlon: { autoDiscover: true, pendingApprovals } } } })),
      subscribe: vi.fn(async (params: { event: (event: unknown) => void }) => {
        onEvent = params.event;
      }),
    } as unknown as UrbitSSEClient;
    const logger = { log: vi.fn(), error: vi.fn() };
    const manager = createSettingsManager(api, logger);

    await manager.load();
    await manager.startSubscription();
    onEvent?.({
      "put-entry": { desk: "moltbot", "bucket-key": "tlon", "entry-key": "pendingApprovals", value: pendingApprovals },
    });

    expect(manager.current.pendingApprovals).toHaveLength(1);
    const logged = JSON.stringify([logger.log.mock.calls, logger.error.mock.calls]);
    // Controls: both lines were written, so the absence below means something.
    expect(logged).toContain("[settings] Loaded: autoDiscover, pendingApprovals");
    expect(logged).toContain("[settings] Update: pendingApprovals");
    expect(logged).not.toContain(SENTINEL);
  });
});
