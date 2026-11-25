import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A coding harness's turn through the `agent` RPC, as the durable queue
 * dispatches it, and what it is allowed to be.
 *
 * The owner switch (private-repo/1p/plans/easy-mcp/PLAN.md, "Owner switch"): a harness is
 * the owner, source `delegated`, only when its key is live with `mcp.owner`,
 * looked up at dispatch so a revoke also covers what the harness queued; an
 * A2A peer never is, whatever its author block says. And a harness's text is
 * never a command. Through the REAL owner-authority resolver and the REAL key
 * store; only the run itself is doubled, so the case can read what the method
 * resolved.
 */

const commandSpy = vi.hoisted(() => vi.fn());
const resetSpy = vi.hoisted(() => vi.fn());

vi.mock("../../commands/agent.js", () => ({
  agentCommand: commandSpy,
  agentCommandFromIngress: commandSpy,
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
const { createApiKey, revokeApiKey } = await import("../api-keys-store.js");

let env: ReturnType<typeof createA2aTestEnvironment>;

const CHAT = "agent:general:aa:harness-chat";

/** A harness key as lane 1's key page makes one, and its author block as the harness door builds it. */
function harnessKey(scopes: Array<"mcp.chat" | "mcp.owner">) {
  const key = createApiKey({ name: "Claude Code (laptop)", scopes, contactId: "contact_laptop" }).record;
  return { key, author: { kind: "agent", displayName: key.name, peerId: `mcp:${key.id}` } };
}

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

function harnessTurn(
  author: Record<string, unknown>,
  message = "please redeploy",
  provenance: Record<string, unknown> = {},
) {
  return {
    message,
    inputProvenance: {
      kind: "remote_peer",
      sourceChannel: "mcp",
      sourceTool: "player-one-mcp",
      remoteAuthor: author,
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
  env = createA2aTestEnvironment("mcp-harness-turn-");
  env.writeAgentsConfig([{ id: "general", default: true }]);
});

afterEach(() => {
  env.dispose();
});

describe("owner authority on a harness's turn", () => {
  it("is not the owner without mcp.owner, even in a stamped chat", async () => {
    const { author } = harnessKey(["mcp.chat"]);

    await invokeAgent(harnessTurn(author));

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("is the owner, delegated, when the key is live with mcp.owner", async () => {
    const { author } = harnessKey(["mcp.chat", "mcp.owner"]);

    await invokeAgent(harnessTurn(author));

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "delegated" });
  });

  it("is not the owner once the key is revoked, for a turn it queued before", async () => {
    const { key, author } = harnessKey(["mcp.chat", "mcp.owner"]);
    revokeApiKey(key.id);

    await invokeAgent(harnessTurn(author));

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("never makes an A2A peer the owner, whatever its author block says", async () => {
    const { author } = harnessKey(["mcp.chat", "mcp.owner"]);

    await invokeAgent(harnessTurn(author, "please redeploy", { sourceChannel: "a2a" }));

    expect(dispatchedRun()).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  it("never takes the owner switch from a connection that only declares the harness", async () => {
    // The door, not the declaration: without the queue's dispatch there is no
    // author block at all, and without one there is no key to look up.
    harnessKey(["mcp.chat", "mcp.owner"]);

    const respond = await invokeAgent(
      { message: "please redeploy", inputProvenance: { kind: "remote_peer", sourceChannel: "mcp" } },
      { connect: { role: "operator", scopes: ["operator.write"] } },
    );

    // Refused at the door now (T-inside-rule, item 13): a client may state only an external user's provenance, so
    // the declared harness runs nothing at all, let alone with the owner switch.
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(commandSpy).not.toHaveBeenCalled();
  });
});

describe("a harness's text", () => {
  it("is never a reset", async () => {
    const { author } = harnessKey(["mcp.chat"]);

    await invokeAgent(harnessTurn(author, "/reset"));

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dispatchedRun().message).toContain("/reset");
  });

  it("is never an inline directive", async () => {
    const { author } = harnessKey(["mcp.chat"]);

    await invokeAgent(harnessTurn(author, "try /model other/model on this"));

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });

  it("is the same rule as an A2A peer's, not a harness-only one (#773)", async () => {
    await invokeAgent(
      harnessTurn({ kind: "agent", displayName: "Rae", peerId: "peer-1" }, "/reset", { sourceChannel: "a2a" }),
    );

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });
});
