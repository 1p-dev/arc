import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./types.js";

// T-7c41d2e9a8b3 (Frank, 28 Nov 2026): the operator's own answer to a question carries the operator's origin into the
// asking chat. Which connections are the operator's is the rule a card answered in a chat meets
// (`isOperatorChatConnection`), read from the connection alone; every other caller's answer is passed on unstamped.

const registry = vi.hoisted(() => ({
  respond: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
}));
vi.mock("../../channels/operator/registry.js", async (load) => ({
  ...(await load<typeof import("../../channels/operator/registry.js")>()),
  respondToOperatorRequest: registry.respond,
}));

const { operatorHandlers } = await import("./operator.js");

const APP_MARK = {
  source: "arc" as const,
  name: "arc-live",
  title: "Live arc",
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};

function client(
  opts: {
    id?: string;
    mode?: string;
    role?: string;
    scopes?: string[];
    internal?: Record<string, unknown>;
  } = {},
): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? ["operator.read", "operator.write", "operator.admin"],
      client: { id: opts.id ?? "player-one-control-ui", mode: opts.mode ?? "ui", version: "1", platform: "web" },
    },
    ...(opts.internal ? { internal: opts.internal } : {}),
  } as GatewayClient;
}

async function answer(
  who: GatewayClient | null,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  registry.respond.mockClear();
  await operatorHandlers["operator.respondToRequest"]({
    params: { requestId: "r-1", answer: "yes", ...params },
    respond: vi.fn(),
    client: who,
    req: {} as never,
    context: {} as never,
    isWebchatConnect: () => false,
  });
  const call = registry.respond.mock.calls.at(-1);
  if (!call) {
    throw new Error("the registry was not asked");
  }
  return call[0];
}

beforeEach(() => {
  registry.respond.mockClear();
});

describe("an answer the operator gives on their own connection carries the operator's origin", () => {
  it("from the Now page or the bell, the operator's own chat UI", async () => {
    expect(await answer(client())).toMatchObject({ answeredAsOperator: true, via: "in-app" });
    expect(await answer(client({ id: "webchat-ui", mode: "webchat" }))).toMatchObject({ answeredAsOperator: true });
  });

  it("from Live arc, an app of this installation an owner's device opened", async () => {
    const recorded = await answer(client({ internal: { app: { ...APP_MARK, mintedByOwner: true } } }));
    expect(recorded).toMatchObject({ answeredAsOperator: true, via: "arc-app" });
  });
});

describe("any other caller's answer carries no origin of its own", () => {
  it("a coding harness on its API key (decision_answer), whatever client it claims", async () => {
    const harness = client({
      internal: {
        apiKeyCaller: {
          keyId: "ak_1",
          contactId: "c-1",
          displayName: "Claude Code",
          scopes: [],
          allowedMethods: new Set(["operator.respondToRequest"]),
        },
      },
    });
    const recorded = await answer(harness);
    expect(recorded.answeredAsOperator).toBeUndefined();
    expect(recorded.answerOrigin).toBe("api");
    expect(recorded.via).toBe("mcp");
  });

  it("refuses an app no owner's device opened and a write-only device connection without operator.admin", async () => {
    for (const who of [
      client({ internal: { app: { ...APP_MARK, mintedByOwner: false } } }),
      client({ scopes: ["operator.read", "operator.write"] }),
      client({ internal: { localRuntimeCapability: { id: "cap" } } }),
      client({ role: "node" }),
    ]) {
      registry.respond.mockClear();
      const respond = vi.fn();
      await operatorHandlers["operator.respondToRequest"]({
        params: { requestId: "r-1", answer: "yes" },
        respond,
        client: who,
        req: {} as never,
        context: {} as never,
        isWebchatConnect: () => false,
      });
      expect(respond).toHaveBeenCalledWith(false, expect.objectContaining({ error: "operator_only" }));
      expect(registry.respond).not.toHaveBeenCalled();
    }
  });

  it("the shared gateway token's connections: the CLI, a backend, a plugin process, even holding admin", async () => {
    for (const who of [
      client({ id: "cli", mode: "cli", scopes: ["operator.admin", "operator.write"] }),
      client({ id: "gateway-client", mode: "backend", scopes: ["operator.admin", "operator.write"] }),
      client({ id: "node-host", mode: "node", scopes: ["operator.admin"] }),
    ]) {
      const recorded = await answer(who);
      expect(recorded.answeredAsOperator).toBeUndefined();
      expect(recorded.answerOrigin).toBe("api");
    }
  });

  it("no connection at all", async () => {
    const recorded = await answer(null);
    expect(recorded.answeredAsOperator).toBeUndefined();
    expect(recorded.answerOrigin).toBe("api");
  });

  it("never from what the params say: a backend naming in-app, the operator and the stamp itself", async () => {
    const recorded = await answer(client({ id: "gateway-client", mode: "backend", scopes: ["operator.admin"] }), {
      via: "in-app",
      from: { displayName: "The operator" },
      answeredAsOperator: true,
      origin: "operator",
    });
    expect(recorded.answeredAsOperator).toBeUndefined();
    expect(recorded.answerOrigin).toBe("api");
    expect(recorded.origin).toBeUndefined();
  });
});
