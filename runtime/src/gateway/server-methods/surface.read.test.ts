// Opening a chat marks it read, in the web app or in a Sidekick panel. The
// panels frame the same chat view but report their own surface ids, and the
// mark-read once fired only for "webchat", so a chat read in a panel stayed
// unread in the web app's sidebar.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sessionIndexMarkRead: vi.fn(() => true),
  emitSessionIndexRead: vi.fn(),
}));

vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexMarkRead: mocks.sessionIndexMarkRead,
}));

vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexRead: mocks.emitSessionIndexRead,
}));

const { surfaceHandlers } = await import("./surface.js");

let seq = 0;
const nextKey = () => `agent:main:aa:read${(seq += 1)}`;

async function presence(params: Record<string, unknown>): Promise<void> {
  const handler = (surfaceHandlers as Record<string, any>)["surface.presence"];
  await handler({
    params: { instanceId: "i-1", ...params },
    respond: () => undefined,
    context: { logGateway: { warn: vi.fn() } },
  });
}

beforeEach(() => {
  mocks.sessionIndexMarkRead.mockClear();
  mocks.emitSessionIndexRead.mockClear();
});

describe("surface.presence marks a chat read when a reader opens it", () => {
  it.each(["webchat", "sidekick-desktop", "sidekick-browser"])(
    "%s attach marks read and announces it",
    async (surface) => {
      const sessionKey = nextKey();
      await presence({ sessionKey, surface, event: "attach" });
      expect(mocks.sessionIndexMarkRead).toHaveBeenCalledWith(sessionKey);
      expect(mocks.emitSessionIndexRead).toHaveBeenCalledWith(sessionKey);
    },
  );

  it("an installed Sidekick on its pre-rename surface name still marks read", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "rider-browser", event: "attach" });
    expect(mocks.sessionIndexMarkRead).toHaveBeenCalledWith(sessionKey);
  });

  it("a viewer beside a chat, not a reader of it, leaves the mark alone", async () => {
    await presence({ sessionKey: nextKey(), surface: "forge", event: "attach" });
    await presence({ sessionKey: nextKey(), surface: "site-assist", event: "attach" });
    expect(mocks.sessionIndexMarkRead).not.toHaveBeenCalled();
  });

  it("a heartbeat on a standing attachment and a detach do no database work", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "sidekick-browser", event: "attach" });
    mocks.sessionIndexMarkRead.mockClear();
    await presence({ sessionKey, surface: "sidekick-browser", event: "refresh" });
    await presence({ sessionKey, surface: "sidekick-browser", event: "detach" });
    expect(mocks.sessionIndexMarkRead).not.toHaveBeenCalled();
  });

  it("announces nothing when the chat was already read", async () => {
    mocks.sessionIndexMarkRead.mockReturnValueOnce(false);
    await presence({ sessionKey: nextKey(), surface: "sidekick-desktop", event: "attach" });
    expect(mocks.emitSessionIndexRead).not.toHaveBeenCalled();
  });
});
