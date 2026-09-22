import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * The `agent` RPC and an agent that runs on another instance.
 *
 * This is the widest door in the runtime: channels, flows, cron, webhooks and
 * both HTTP surfaces arrive here. `isRegisteredAgentId` answers TRUE for an
 * imported agent -- registration and dispatch eligibility are separate claims
 * (`engram/concepts/decisions/agent-registration-authority.md`) -- so the id was
 * accepted and the refusal came late, out of `prepareAgentCommandExecution`,
 * after session loading, owner-authority inheritance, spawn admission and
 * delivery-plan resolution, as "Session agent is not registered or its ACP
 * runtime is unavailable". Neither the cause nor anything a caller can act on.
 *
 * The case that BITES is `never reaches the agent command`. `agentCommand` is
 * where all of that local work happens, so if the spy is called the branch was
 * taken too late. The second is the sentence and its machine token, which is
 * what a page, a channel or a flow has to branch on.
 */

const commandSpy = vi.hoisted(() => vi.fn());

vi.mock("../../commands/agent.js", () => ({
  agentCommand: commandSpy,
  agentCommandFromIngress: commandSpy,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/does-not-matter/sessions.json",
      entry: { sessionId: "session-a2a-agent-rpc", sessionFile: "/tmp/does-not-matter/session.jsonl" },
      canonicalKey: rawKey,
    }),
  };
});

const { agentHandlers } = await import("./agent.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } = await import("../../a2a/store/grants.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");

type A2aTestEnvironment = ReturnType<typeof createA2aTestEnvironment>;

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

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

async function invokeAgent(params: Record<string, unknown>) {
  const respond = vi.fn();
  // `idempotencyKey` is required by the method's schema, which validates before
  // any of this runs: without it every case below would refuse on the schema
  // and prove nothing. The local control at the end is what caught that.
  params = { idempotencyKey: `agent-${Math.random()}`, ...params };
  await agentHandlers.agent({
    params: params as never,
    respond: respond as never,
    req: { type: "req", id: `agent-${Math.random()}`, method: "agent" },
    client: null,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

function refusal(respond: ReturnType<typeof vi.fn>) {
  return respond.mock.calls[0]?.[2] as { message?: string; details?: { reason?: string } } | undefined;
}

async function setUpImport() {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
  env.writeAgentsConfig([
    { id: "wanda", default: true },
    { id: "acme-researcher", runtime: { type: "a2a" } },
  ]);
  return { grant };
}

beforeEach(() => {
  commandSpy.mockReset();
  commandSpy.mockResolvedValue({ runId: "should-never-run" });
  env = createA2aTestEnvironment("a2a-agent-rpc-");
});

afterEach(() => {
  env.dispose();
});

describe("the agent RPC and an imported agent", () => {
  // THE ONE THAT BITES.
  it("never reaches the agent command, by agentId or by session key", async () => {
    await setUpImport();

    const byAgentId = await invokeAgent({ agentId: "acme-researcher", message: "are the numbers ready?" });
    const bySessionKey = await invokeAgent({
      sessionKey: "agent:acme-researcher:main",
      message: "are the numbers ready?",
    });

    expect(commandSpy).not.toHaveBeenCalled();
    for (const respond of [byAgentId, bySessionKey]) {
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ message: expect.any(String) }));
    }
  });

  it("refuses with the connection's reason rather than an unavailable ACP runtime", async () => {
    await setUpImport();
    const error = refusal(await invokeAgent({ agentId: "acme-researcher", message: "hello" }));

    expect(error?.details?.reason).toBe("no_transport");
    expect(error?.message).toContain("cannot reach it yet");
    expect(error?.message).not.toContain("ACP runtime is unavailable");
    expect(error?.message).not.toContain("unknown agent id");
  });

  it("says revoked once a person has revoked the grant", async () => {
    const { grant } = await setUpImport();
    await revokeA2aGrant(grant.grantId);

    const error = refusal(await invokeAgent({ agentId: "acme-researcher", message: "hello" }));

    expect(error?.details?.reason).toBe("grant_revoked");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("leaves an ordinary local agent alone", async () => {
    await setUpImport();
    await invokeAgent({ agentId: "wanda", message: "hello" });
    // Control: a passing refusal test proves nothing if this branch refuses
    // everything.
    expect(commandSpy).toHaveBeenCalled();
  });
});
