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
const { buildSurfaceContext, detachSurface, hasDynamicSurface } = await import("../../sessions/surface-presence.js");

let seq = 0;
const nextKey = () => `agent:main:aa:read${(seq += 1)}`;

type PresenceReply = {
  ok: boolean;
  payload?: unknown;
  error?: { code?: string; message?: string };
};

async function presence(params: Record<string, unknown>, client?: unknown): Promise<PresenceReply> {
  let reply: PresenceReply = { ok: false };
  const handler = surfaceHandlers["surface.presence"] as unknown as (ctx: {
    params: Record<string, unknown>;
    client?: unknown;
    respond: (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => void;
    context: { logGateway: { warn: ReturnType<typeof vi.fn> } };
  }) => Promise<void>;
  await handler({
    params: { instanceId: "i-1", ...params },
    ...(client !== undefined ? { client } : {}),
    respond: (ok, payload, error) => {
      reply = { ok, payload, error };
    },
    context: { logGateway: { warn: vi.fn() } },
  });
  return reply;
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

  it("rejects the retired Easy Rider surface names and leaves the read mark alone", async () => {
    const sessionKey = nextKey();
    const res = await presence({ sessionKey, surface: "rider-browser", event: "attach" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("surface_presence_unknown_surface");
    expect(mocks.sessionIndexMarkRead).not.toHaveBeenCalled();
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

  it("requires an owner connection and strips control characters from meta, env, and frontTab", async () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };

    const blockedKey = nextKey();
    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const refused = await presence({ sessionKey: blockedKey, surface: "webchat", event: "attach" }, caller);
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatchObject({ code: "owner_only" });
    }
    expect(hasDynamicSurface(blockedKey, "webchat")).toBe(false);
    expect(mocks.sessionIndexMarkRead).not.toHaveBeenCalled();

    const okKey = nextKey();
    const accepted = await presence(
      {
        sessionKey: okKey,
        surface: "sidekick-browser",
        event: "attach",
        meta: "https://example.invalid\n[Injected]",
        env: { os: "Linux\r\nExtra", device: "BOX\x001" },
        frontTab: { host: "app.example\nline2", title: "Doc\r\nTitle" },
      },
      ownerApp,
    );
    expect(accepted.ok).toBe(true);
    const context = buildSurfaceContext(okKey, false) ?? "";
    expect(context.split("\n")).toHaveLength(2);
    expect(context).toContain("https://example.invalid [Injected]");
    expect(context).toContain("app.example line2");
    expect(context).toContain("Doc Title");
    expect(context).toContain("Linux Extra");
    expect(context).toContain("BOX 1");
    detachSurface(okKey, "sidekick-browser", "i-1");
  });
});
