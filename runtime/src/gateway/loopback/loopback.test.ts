// Tests for the loopback runtime client and the subagent backend fallback.
//
// The case this file exists for: the client
// must ALWAYS dial 127.0.0.1 and must never honour PLAYER_ONE_GATEWAY_LISTEN_URL. On k8s
// tenants that variable holds the public URL for the UI and the auth client, so
// a client that read it would open a WebSocket through Cloudflare, get an HTTP 200
// instead of a 101 upgrade, and fail every RPC with "gateway_error: Unexpected
// server response: 200".
//
// The two entry points also disagree about token precedence on purpose, which
// is invisible until a tenant sets both, so both orders are pinned.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ClientOptions = {
  url: string;
  token?: string;
  requestTimeoutMs: number;
  onHelloOk?: () => void;
  onConnectError?: (err: Error) => void;
  onClose?: (code: number, reason: string) => void;
  [key: string]: unknown;
};

const constructed = vi.hoisted(() => [] as ClientOptions[]);
const behaviour = vi.hoisted(() => ({
  mode: "hello" as "hello" | "error" | "silent" | "sequence",
  sequence: [] as Array<"hello" | { close: [number, string] }>,
}));
const stopped = vi.hoisted(() => ({ count: 0 }));
const requestCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("../client.js", () => ({
  GatewayClient: class {
    constructor(public options: ClientOptions) {
      constructed.push(options);
    }
    start() {
      if (behaviour.mode === "sequence") {
        const next = behaviour.sequence.shift();
        if (next === "hello") {
          queueMicrotask(() => this.options.onHelloOk?.());
        } else if (next && "close" in next) {
          queueMicrotask(() => this.options.onClose?.(next.close[0], next.close[1]));
        }
        return;
      }
      if (behaviour.mode === "hello") {
        queueMicrotask(() => this.options.onHelloOk?.());
      }
      if (behaviour.mode === "error") {
        queueMicrotask(() => this.options.onConnectError?.(new Error("refused")));
      }
    }
    stop() {
      stopped.count += 1;
    }
    request<T>() {
      requestCalls.count += 1;
      return Promise.resolve({} as T);
    }
  },
}));

const { withLoopbackGateway } = await import("./client.js");
const { createLoopbackGatewaySubagentBackend, createPluginSubagentBackend, shouldFallbackToLoopbackSubagent } =
  await import("./subagent-backend.js");

const ENV_KEYS = [
  "PLAYER_ONE_GATEWAY_PORT",
  "PLAYER_ONE_GATEWAY_TOKEN",
  "PLAYER_ONE_GATEWAY_LISTEN_URL",
  "FLOWDOWN_AGENT_GATEWAY_TOKEN",
  "FLOWDOWN_AGENT_GATEWAY_WS_URL",
] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  constructed.length = 0;
  stopped.count = 0;
  requestCalls.count = 0;
  behaviour.mode = "hello";
  behaviour.sequence = [];
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
});

describe("withLoopbackGateway", () => {
  it("always dials loopback, whatever PLAYER_ONE_GATEWAY_LISTEN_URL says", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    process.env.PLAYER_ONE_GATEWAY_LISTEN_URL = "https://ai.example.com";
    await withLoopbackGateway(async () => undefined);
    expect(constructed[0].url).toBe("ws://127.0.0.1:18789");
  });

  it("honours the port, since that is the one thing that does vary", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    process.env.PLAYER_ONE_GATEWAY_PORT = " 18999 ";
    await withLoopbackGateway(async () => undefined);
    expect(constructed[0].url).toBe("ws://127.0.0.1:18999");
  });

  it("prefers the gateway token, then the flowdown one", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "gateway";
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "flowdown";
    await withLoopbackGateway(async () => undefined);
    expect(constructed[0].token).toBe("gateway");

    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    await withLoopbackGateway(async () => undefined);
    expect(constructed[1].token).toBe("flowdown");
  });

  it("refuses to connect at all with no token, rather than dialling anonymously", async () => {
    await expect(withLoopbackGateway(async () => undefined)).rejects.toThrow(/PLAYER_ONE_GATEWAY_TOKEN is not set/);
    expect(constructed).toHaveLength(0);
  });

  it("connects as an admin operator with the tool-events capability", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    await withLoopbackGateway(async () => undefined);
    expect(constructed[0].role).toBe("operator");
    expect(constructed[0].mode).toBe("backend");
    expect(constructed[0].scopes).toEqual(["operator.admin", "operator.read", "operator.write", "operator.approvals"]);
    expect(constructed[0].caps).toEqual(["tool-events"]);
  });

  it("retries once on a pre-connect 1000 handshake timeout before sending any request frame", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    behaviour.mode = "sequence";
    behaviour.sequence = [{ close: [1000, "handshake timeout"] }, "hello"];
    let fnCalls = 0;
    await withLoopbackGateway(
      async (client) => {
        fnCalls += 1;
        await client.request("models.list");
      },
      { handshakeRetryBackoffMs: 1 },
    );
    expect(constructed).toHaveLength(2);
    expect(fnCalls).toBe(1);
    expect(requestCalls.count).toBe(1);
  });

  it("does not retry non-handshake-timeout closes or past one retry", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    behaviour.mode = "sequence";
    behaviour.sequence = [{ close: [1006, "abnormal"] }];
    await expect(withLoopbackGateway(async () => undefined, { handshakeRetryBackoffMs: 1 })).rejects.toThrow(/1006/);
    expect(constructed).toHaveLength(1);

    constructed.length = 0;
    behaviour.sequence = [{ close: [1000, "handshake timeout"] }, { close: [1000, "handshake timeout"] }];
    await expect(withLoopbackGateway(async () => undefined, { handshakeRetryBackoffMs: 1 })).rejects.toThrow(
      /handshake timeout/,
    );
    expect(constructed).toHaveLength(2);
    expect(requestCalls.count).toBe(0);
  });

  it("returns the callback's value and closes the client", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    await expect(withLoopbackGateway(async () => "value")).resolves.toBe("value");
    expect(stopped.count).toBe(1);
  });

  it("closes the client even when the callback throws", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    await expect(
      withLoopbackGateway(async () => {
        throw new Error("tool failed");
      }),
    ).rejects.toThrow("tool failed");
    expect(stopped.count).toBe(1);
  });

  it("takes the default request timeout, and the caller's when given", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    await withLoopbackGateway(async () => undefined);
    expect(constructed[0].requestTimeoutMs).toBe(30_000);
    await withLoopbackGateway(async () => undefined, { requestTimeoutMs: 5_000 });
    expect(constructed[1].requestTimeoutMs).toBe(5_000);
  });

  it("fails the connect rather than hanging when the gateway refuses", async () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "t";
    behaviour.mode = "error";
    await expect(withLoopbackGateway(async () => undefined)).rejects.toThrow("refused");
  });
});

describe("createLoopbackGatewaySubagentBackend", () => {
  it("prefers the flowdown token, the opposite way round from withLoopbackGateway", async () => {
    // Deliberate: the flowdown agent has its own credential, and this backend is
    // its path. Pinned because a tenant with both set is where it would show.
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "gateway";
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "flowdown";
    await createLoopbackGatewaySubagentBackend();
    expect(constructed[0].token).toBe("flowdown");
  });

  it("lets the flowdown websocket URL override loopback", async () => {
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "t";
    process.env.FLOWDOWN_AGENT_GATEWAY_WS_URL = "ws://gateway.internal:9000";
    await createLoopbackGatewaySubagentBackend();
    expect(constructed[0].url).toBe("ws://gateway.internal:9000");
  });

  it("falls back to loopback on the configured port", async () => {
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "t";
    process.env.PLAYER_ONE_GATEWAY_PORT = "18999";
    await createLoopbackGatewaySubagentBackend();
    expect(constructed[0].url).toBe("ws://127.0.0.1:18999");
  });

  it("connects with no token at all rather than refusing", async () => {
    // Unlike withLoopbackGateway. Also deliberate, also invisible until it
    // matters, so it is written down here.
    const backend = await createLoopbackGatewaySubagentBackend();
    expect(constructed[0].token).toBeUndefined();
    expect(backend.kind).toBe("loopback-gateway");
  });

  it("closes the client when asked", async () => {
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "t";
    const backend = await createLoopbackGatewaySubagentBackend();
    await backend.close();
    expect(stopped.count).toBe(1);
  });

  it("connects with least-privilege read/write scopes without operator.admin", async () => {
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN = "t";
    const backend = await createLoopbackGatewaySubagentBackend();
    expect(constructed[0].scopes).toEqual(["operator.read", "operator.write"]);
    expect(constructed[0].scopes).not.toContain("operator.admin");
    await backend.close();
  });
});

describe("createPluginSubagentBackend", () => {
  const api = () => {
    const run = vi.fn(async () => ({ runId: "r1" }));
    const waitForRun = vi.fn(async () => ({ status: "ok" as const }));
    const getSessionMessages = vi.fn(async () => ({ messages: [] }));
    return {
      api: { runtime: { subagent: { run, waitForRun, getSessionMessages } } },
      run,
      waitForRun,
      getSessionMessages,
    };
  };

  it("declares itself the plugin-runtime backend", () => {
    expect(createPluginSubagentBackend(api().api).kind).toBe("plugin-runtime");
  });

  it("passes each call straight through", async () => {
    const h = api();
    const backend = createPluginSubagentBackend(h.api);
    await backend.run({ sessionKey: "agent:main:main", message: "hi" });
    await backend.waitForRun({ runId: "r1" });
    await backend.getSessionMessages({ sessionKey: "agent:main:main" });
    expect(h.run).toHaveBeenCalledWith({ sessionKey: "agent:main:main", message: "hi" });
    expect(h.waitForRun).toHaveBeenCalledWith({ runId: "r1" });
    expect(h.getSessionMessages).toHaveBeenCalledWith({ sessionKey: "agent:main:main" });
  });

  it("has nothing to close", async () => {
    await expect(createPluginSubagentBackend(api().api).close()).resolves.toBeUndefined();
  });
});

describe("shouldFallbackToLoopbackSubagent", () => {
  it("recognises the three ways the runtime says it has no request scope", () => {
    for (const message of [
      "subagent methods are only available during a gateway request",
      "this operation requires a gateway request scope",
      "No scope set",
    ]) {
      expect(shouldFallbackToLoopbackSubagent(new Error(message))).toBe(true);
    }
  });

  it("matches regardless of case or surrounding text", () => {
    expect(shouldFallbackToLoopbackSubagent(new Error("Error: NO SCOPE SET (while healing flow f1)"))).toBe(true);
  });

  it("reads a thrown non-Error too", () => {
    expect(shouldFallbackToLoopbackSubagent("No scope set")).toBe(true);
    expect(shouldFallbackToLoopbackSubagent({ toString: () => "No scope set" })).toBe(true);
  });

  it("does not divert a real failure onto a different transport", () => {
    for (const message of ["agent not found", "rate limited", "scope", "gateway request failed", ""]) {
      expect(shouldFallbackToLoopbackSubagent(new Error(message))).toBe(false);
    }
    expect(shouldFallbackToLoopbackSubagent(undefined)).toBe(false);
  });
});
