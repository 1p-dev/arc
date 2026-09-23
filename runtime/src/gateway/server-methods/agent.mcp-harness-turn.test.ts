import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A coding harness's turn through the `agent` RPC, as the durable queue
 * dispatches it, and what it is allowed to be.
 *
 * The owner switch (planning/easy-mcp/README.md, "Owner switch"): a harness is
 * the owner, source `delegated`, only when its key is live with `mcp.owner`,
 * looked up at dispatch so a revoke also covers what the harness queued; an
 * A2A peer never is, whatever its author block says. And a harness's text is
 * never a command. Through the REAL owner-authority resolver; the run itself
 * and the key store's one lookup are what is doubled, the first so the case
 * can read what the method resolved, the second because the store's scope
 * vocabulary is lane 1's to widen (`mcp-owner-delegation.test.ts` pins the
 * lookup against the real store).
 */

const commandSpy = vi.hoisted(() => vi.fn());
const keys = vi.hoisted(() => ({ live: new Map<string, { scopes: string[] }>() }));
const resetSpy = vi.hoisted(() => vi.fn());

vi.mock("../../commands/agent.js", () => ({
  agentCommand: commandSpy,
  agentCommandFromIngress: commandSpy,
}));

vi.mock("../api-keys-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api-keys-store.js")>()),
  resolveLiveApiKeyById: (id: string) => {
    const key = keys.live.get(id);
    return key ? { id, name: "Claude Code (laptop)", scopes: key.scopes } : null;
  },
}));

vi.mock("../session-reset-service.js", () => ({
  performGatewaySessionReset: resetSpy,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/mcp-harness-turn/sessions.json",
      entry: {
        sessionId: "session-mcp-harness-turn",
        sessionFile: "/tmp/mcp-harness-turn/session.jsonl",
        // A chat the operator has driven: the sticky stamp stands.
        ownerAuthority: true,
      },
      canonicalKey: rawKey,
    }),
  };
});

const { agentHandlers } = await import("./agent.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");

let env: ReturnType<typeof createA2aTestEnvironment>;

const CHAT = "agent:general:aa:harness-chat";

const HARNESS_AUTHOR = { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" };

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** The forced synthetic client the durable queue dispatches a row on (`gateway/server-plugins.ts`). */
const QUEUE_DISPATCH = { internal: { allowRemoteAuthorAttribution: true } };

async function invokeAgent(params: Record<string, unknown>, client: Record<string, unknown> = QUEUE_DISPATCH) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey: `agent-${Math.random()}`, sessionKey: CHAT, ...params } as never,
    respond: respond as never,
    req: { type: "req", id: `agent-${Math.random()}`, method: "agent" },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

function harnessTurn(message = "please redeploy", provenance: Record<string, unknown> = {}) {
  return {
    message,
    inputProvenance: {
      kind: "remote_peer",
      sourceChannel: "mcp",
      sourceTool: "easy-mcp",
      remoteAuthor: HARNESS_AUTHOR,
      ...provenance,
    },
  };
}

function dispatchedRun(): {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  parseInlineDirectives?: boolean;
  message?: string;
} {
  const ingressOpts = commandSpy.mock.calls[0]?.[0] as ReturnType<typeof dispatchedRun> | undefined;
  if (!ingressOpts) {
    throw new Error("no run was dispatched");
  }
  return ingressOpts;
}

beforeEach(() => {
  commandSpy.mockReset();
  commandSpy.mockResolvedValue({ runId: "run-1" });
  resetSpy.mockReset();
  keys.live.clear();
  env = createA2aTestEnvironment("mcp-harness-turn-");
  env.writeAgentsConfig([{ id: "general", default: true }]);
});

afterEach(() => {
  env.dispose();
});

describe("owner authority on a harness's turn", () => {
  it("is not the owner without mcp.owner, even in a stamped chat", async () => {
    keys.live.set("ak_laptop", { scopes: ["mcp.chat"] });

    await invokeAgent(harnessTurn());

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("is the owner, delegated, when the key is live with mcp.owner", async () => {
    keys.live.set("ak_laptop", { scopes: ["mcp.chat", "mcp.owner"] });

    await invokeAgent(harnessTurn());

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "delegated" });
  });

  it("is not the owner once the key is revoked, for a turn it queued before", async () => {
    // Revoked or expired: the store answers nothing for the id.
    await invokeAgent(harnessTurn());

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("never makes an A2A peer the owner, whatever its author block says", async () => {
    keys.live.set("ak_laptop", { scopes: ["mcp.chat", "mcp.owner"] });

    await invokeAgent(harnessTurn("please redeploy", { sourceChannel: "a2a" }));

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("never takes the owner switch from a connection that only declares the harness", async () => {
    // The door, not the declaration: without the queue's dispatch there is no
    // author block at all, and without one there is no key to look up.
    keys.live.set("ak_laptop", { scopes: ["mcp.chat", "mcp.owner"] });

    await invokeAgent(
      { message: "please redeploy", inputProvenance: { kind: "remote_peer", sourceChannel: "mcp" } },
      { connect: { role: "operator", scopes: ["operator.write"] } },
    );

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });
});

describe("a harness's text", () => {
  it("is never a reset", async () => {
    await invokeAgent(harnessTurn("/reset"));

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dispatchedRun().message).toContain("/reset");
  });

  it("is never an inline directive", async () => {
    await invokeAgent(harnessTurn("try /model other/model on this"));

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });

  it("leaves an A2A peer's turn as it was", async () => {
    await invokeAgent(
      harnessTurn("hello", {
        sourceChannel: "a2a",
        remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-1" },
      }),
    );

    expect(dispatchedRun().parseInlineDirectives).toBeUndefined();
  });
});
