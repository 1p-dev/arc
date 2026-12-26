import { beforeEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => ({
  respond: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
  cancel: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
  explain: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true, explained: true })),
}));
vi.mock("../../channels/operator/registry.js", async (load) => ({
  ...(await load<typeof import("../../channels/operator/registry.js")>()),
  respondToOperatorRequest: registry.respond,
  cancelOperatorRequest: registry.cancel,
  explainOperatorRequest: registry.explain,
}));

const { operatorHandlers } = await import("./operator.js");

/** An Arc app's own connection, as the connect handler marks it, its title the one its credential was minted with. */
const appClient = {
  connect: {
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    client: { id: "player-one-app", mode: "app", displayName: "Spoofed", version: "1", platform: "web" },
  },
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      title: "Live arc",
      mintedByOwner: true,
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
    },
  },
};

async function call(
  method: "operator.respondToRequest" | "operator.cancelRequest" | "operator.explainRequest",
  params: Record<string, unknown>,
) {
  const respond = vi.fn();
  await operatorHandlers[method]({
    params,
    respond,
    client: appClient as never,
    req: {} as never,
    context: {} as never,
    isWebchatConnect: () => false,
  });
  return respond;
}

beforeEach(() => {
  registry.respond.mockClear();
  registry.cancel.mockClear();
  registry.explain.mockClear();
});

// Frank, 23 Nov 2026, 21:40-21:41: an answer from the org map app is his own, marked as from that app; the app cannot
// say otherwise (the review of ef7b34bb9e, P3 3).
describe("an operator request an app answers or cancels", () => {
  it("is recorded as from the app by its key and minted title, whatever via and from the app sent", async () => {
    await call("operator.respondToRequest", {
      requestId: "r-1",
      answer: "yes",
      via: "telegram",
      from: { senderId: "someone-else", displayName: "Somebody" },
    });
    expect(registry.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "r-1",
        answer: "yes",
        via: "arc-app",
        from: { senderId: "app:arc:arc-live", displayName: "Live arc" },
      }),
    );
  });

  it("is cancelled with the gateway's reason naming the app, not the reason the app sent", async () => {
    await call("operator.cancelRequest", { requestId: "r-2", reason: "the agent said so" });
    expect(registry.cancel).toHaveBeenCalledWith({
      requestId: "r-2",
      reason: "cancelled by the operator from the Live arc app",
      via: "arc-app",
      from: { senderId: "app:arc:arc-live", displayName: "Live arc" },
      cancelledAsOperator: true,
    });
  });

  // Frank, 26 Nov 2026: "Explain more" is a press on the same card; the chat is told which app it came from.
  it("records an Explain more press as from the app, by its key and minted title, and takes no via", async () => {
    const respond = await call("operator.explainRequest", { requestId: "r-3" });
    expect(registry.explain).toHaveBeenCalledWith({
      requestId: "r-3",
      via: "arc-app",
      from: { senderId: "app:arc:arc-live", displayName: "Live arc" },
    });
    expect(respond).toHaveBeenCalledWith(true, { ok: true, explained: true });

    registry.explain.mockClear();
    const spoofed = await call("operator.explainRequest", { requestId: "r-3", via: "telegram" });
    expect(spoofed).toHaveBeenCalledWith(false, expect.objectContaining({ error: "invalid_params" }));
    expect(registry.explain).not.toHaveBeenCalled();
  });

  it("refuses an app minted by a non-owner device on answer, cancel, and explain", async () => {
    const nonOwnerApp = {
      ...appClient,
      internal: { app: { ...appClient.internal.app, mintedByOwner: false } },
    };
    for (const [method, params] of [
      ["operator.respondToRequest", { requestId: "r-1", answer: "yes" }],
      ["operator.cancelRequest", { requestId: "r-2" }],
      ["operator.explainRequest", { requestId: "r-3" }],
    ] as const) {
      const respond = vi.fn();
      await operatorHandlers[method]({
        params,
        respond,
        client: nonOwnerApp as never,
        req: {} as never,
        context: {} as never,
        isWebchatConnect: () => false,
      });
      expect(respond, method).toHaveBeenCalledWith(false, expect.objectContaining({ error: "operator_only" }));
    }
    expect(registry.respond).not.toHaveBeenCalled();
    expect(registry.cancel).not.toHaveBeenCalled();
    expect(registry.explain).not.toHaveBeenCalled();
  });
});
