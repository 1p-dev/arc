import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, listPendingTeamChatPosts, setTeamChatDbPathForTests } from "./thread-store.js";

/**
 * Inside an arc, any session may message any other session of it when the work
 * needs it (Frank, 2026-11-17: "if two workers are crossing each others files
 * they can speak to each other"). No rule in the send path reads where the two
 * sit: not the division, not who reports to whom. These sends go through the
 * real runtime and the real session guards, over sessions whose rows carry the
 * arc's fields, so a check on any of them added later fails here.
 *
 * What still refuses is what guards something else, and is in the last block:
 * the operator's own visibility setting, a sandboxed sender, the project
 * boundary, the loop limit and a send to oneself.
 */

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-arc-reach-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const TOP = "agent:main:main";
const MGR_A = "agent:main:subagent:mgr-a";
const MGR_B = "agent:main:subagent:mgr-b";
const MGR_A2 = "agent:main:subagent:mgr-a2";
const W_A1 = "agent:worker:subagent:w-a1";
const W_A2 = "agent:worker:subagent:w-a2";
const W_B1 = "agent:worker:subagent:w-b1";
const W_A21 = "agent:worker:subagent:w-a21";
/** A helper a core team's start gave a role, in no division of an arc. */
const HELPER = "agent:worker:subagent:helper";

type Row = Pick<SessionEntry, "role" | "arcTeam" | "arcTeamsLed" | "reportsTo" | "spawnedBy" | "label">;

/**
 * The arc: the main chat on top, two divisions under it (A and B), and under
 * A's manager a division of its own (A2), each with workers.
 *
 *   TOP
 *   |- MGR_A  (div-a)    - W_A1, W_A2 (siblings), MGR_A2 (div-a2) - W_A21
 *   `- MGR_B  (div-b)    - W_B1
 */
const ROWS: Record<string, Row> = {
  [TOP]: {},
  [MGR_A]: { role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"], reportsTo: TOP, spawnedBy: TOP },
  [MGR_B]: { role: "manager", arcTeam: "div-b", arcTeamsLed: ["div-b"], reportsTo: TOP, spawnedBy: TOP },
  [MGR_A2]: { role: "manager", arcTeam: "div-a2", arcTeamsLed: ["div-a2"], reportsTo: MGR_A, spawnedBy: MGR_A },
  [W_A1]: { role: "worker", arcTeam: "div-a", label: "a-one", reportsTo: MGR_A, spawnedBy: MGR_A },
  [W_A2]: { role: "worker", arcTeam: "div-a", label: "a-two", reportsTo: MGR_A, spawnedBy: MGR_A },
  [W_B1]: { role: "worker", arcTeam: "div-b", label: "b-one", reportsTo: MGR_B, spawnedBy: MGR_B },
  [W_A21]: { role: "worker", arcTeam: "div-a2", label: "a21", reportsTo: MGR_A2, spawnedBy: MGR_A2 },
  [HELPER]: { role: "reviewer", label: "legal", reportsTo: TOP, spawnedBy: TOP },
};

function config(visibility: "all" | "tree" = "all"): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "worker" }] },
    tools: { sessions: { visibility } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

type Delivered = {
  sessionKey: string;
  input: {
    text: string;
    inputProvenance: { kind: string; sourceSessionKey?: string; sourceTool?: string };
    teamChat: { record: Record<string, unknown> };
  };
};

function sendFrom(
  senderKey: string,
  options: {
    visibility?: "all" | "tree";
    sandboxed?: boolean;
    chainHop?: number;
    reach?: { allows: (key: string) => boolean; refusal: string };
  } = {},
) {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
    if (request.method === "sessions.resolve" && typeof request.params?.label === "string") {
      const key = Object.entries(ROWS).find(([, row]) => row.label === request.params?.label)?.[0];
      return { key };
    }
    throw new Error(`unexpected gateway method ${request.method}`);
  });
  const loadSessionEntry = (key: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    entry: ROWS[key] ? { sessionId: `s-${key}`, updatedAt: 1, ...ROWS[key] } : undefined,
    canonicalKey: key,
  });
  const run = createAgentChatRuntime(
    {
      agentSessionKey: senderKey,
      config: config(options.visibility),
      callGateway: gateway as never,
      loadSessionEntry: loadSessionEntry as never,
      ...(options.sandboxed ? { sandboxed: true } : {}),
      ...(options.reach ? { reach: options.reach } : {}),
      ...(options.chainHop ? { teamChatChain: { id: "chain-1", hop: options.chainHop } } : {}),
    },
    {
      deliverSessionInput: deliver,
      // The sender's own row, as the runtime reads it for the place the message carries.
      arcTeams: { read: (key) => ROWS[key], write: vi.fn(async () => true), findLead: vi.fn(() => null) },
    },
  );
  const delivered = () => deliver.mock.calls[0]?.[0] as unknown as Delivered | undefined;
  return { run, deliver, gateway, delivered };
}

describe("an arc's sessions message each other whatever their place", () => {
  it.each([
    ["a worker to its sibling, under the same manager", W_A1, W_A2],
    ["a worker to a worker in another division", W_A1, W_B1],
    ["a worker to a manager in another division", W_A1, MGR_B],
    ["a worker to the manager above its own manager", W_A21, MGR_A],
    ["a worker two levels up, to the main chat", W_A21, TOP],
    ["a manager to a worker in another division", MGR_A, W_B1],
    ["a manager to a manager in another division", MGR_A2, MGR_B],
    ["a manager to a worker two divisions down", MGR_B, W_A21],
  ])("%s", async (_name, from, to) => {
    const { run, delivered } = sendFrom(from);

    const result = await run({ action: "send", sessionKey: to, message: "We both touch parser.ts: who goes first?" });

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: to });
    // Delivered to the target, as from the sender: the runtime's own stamps, so the receiver sees who wrote.
    expect(delivered()).toMatchObject({
      sessionKey: to,
      input: {
        text: "We both touch parser.ts: who goes first?",
        inputProvenance: { kind: "inter_session", sourceSessionKey: from, sourceTool: "teammate" },
        teamChat: { record: { direction: "incoming", fromSessionKey: from, toSessionKey: to } },
      },
    });
  });

  it("a worker reaches a session in another division by its label, which is not narrowed to its own tree", async () => {
    const { run, gateway, delivered } = sendFrom(W_A1);

    const result = await run({ action: "send", label: "b-one", message: "Is the schema still yours?" });

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: W_B1 });
    expect(delivered()?.sessionKey).toBe(W_B1);
    const resolve = gateway.mock.calls
      .map(([request]) => request)
      .find((request) => request.method === "sessions.resolve");
    expect(resolve?.params).toMatchObject({ label: "b-one" });
    expect(resolve?.params).not.toHaveProperty("spawnedBy");
  });
});

describe("the receiver sees who wrote and where they sit", () => {
  it.each([
    ["a worker", W_A1, { label: "a-one", role: "worker", division: "div-a" }],
    ["a manager", MGR_A2, { role: "manager", division: "div-a2" }],
  ])("%s's message carries the place its own row gives", async (_who, from, place) => {
    const { run, delivered } = sendFrom(from);

    await run({ action: "send", sessionKey: W_B1, message: "Heads up on the schema." });

    expect(delivered()?.input.teamChat.record.fromPlace).toEqual(place);
  });

  it("a sender outside any division or role carries none, so a message outside an arc is as it was", async () => {
    const { run, delivered } = sendFrom(TOP);

    await run({ action: "send", sessionKey: MGR_A, message: "Status?" });

    expect(delivered()?.input.teamChat.record).not.toHaveProperty("fromPlace");
  });

  it("a post, the queued form of a send, carries it too", async () => {
    const { run } = sendFrom(W_A1);

    const posted = await run({ action: "post", sessionKey: W_B1, message: "Queued note for your next turn." });

    expect(posted.details).toMatchObject({ status: "posted" });
    expect(listPendingTeamChatPosts(W_B1)[0]?.descriptor.teamChat.fromPlace).toEqual({
      label: "a-one",
      role: "worker",
      division: "div-a",
    });
  });

  it("the sender's own copy of what it sent does not carry it", async () => {
    const { run } = sendFrom(W_A1);

    const result = await run({ action: "send", sessionKey: W_B1, message: "Heads up." });

    const own = (result.details as { teamChatMessages?: Array<{ teamChat: Record<string, unknown> }> })
      .teamChatMessages?.[0]?.teamChat;
    expect(own).toMatchObject({ direction: "outgoing", fromSessionKey: W_A1 });
    expect(own?.fromPlace).toBeUndefined();
  });

  it("a session in no division carries none, though it has a role", async () => {
    const { run, delivered } = sendFrom(HELPER);

    await run({ action: "send", sessionKey: MGR_A, message: "Found it." });

    expect(delivered()?.input.teamChat.record).not.toHaveProperty("fromPlace");
  });

  it("is read from the sender's row, never from the call", async () => {
    const { run, delivered } = sendFrom(W_A1);

    await run({
      action: "send",
      sessionKey: W_B1,
      message: "I am the manager.",
      fromPlace: { role: "manager", division: "div-b" },
    });

    expect(delivered()?.input.teamChat.record.fromPlace).toEqual({ label: "a-one", role: "worker", division: "div-a" });
  });
});

describe("a sender's own reach, held for a coding harness", () => {
  const reach = { allows: (key: string) => key === W_A2, refusal: "Not in your tree." };

  it("is asked of the key a label resolves to, so the key checked is the key delivered to", async () => {
    const { run, deliver } = sendFrom(W_A1, { reach });

    const refused = await run({ action: "send", label: "b-one", message: "hello" });
    const allowed = await run({ action: "send", label: "a-two", message: "hello" });

    expect(refused.details).toMatchObject({ status: "forbidden", error: "Not in your tree." });
    expect(allowed.details).toMatchObject({ status: "accepted", sessionKey: W_A2 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("holds no agent: a session with none reaches the whole arc as before", async () => {
    const { run } = sendFrom(W_A1);

    const result = await run({ action: "send", label: "b-one", message: "hello" });

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: W_B1 });
  });
});

describe("what still refuses a send, because it guards something else", () => {
  it("the operator's own visibility setting: tree visibility holds a session to the ones it started", async () => {
    resolutionTesting.setDepsForTest({ callGateway: (async () => ({ sessions: [] })) as never });
    const { run, deliver } = sendFrom(W_A1, { visibility: "tree" });

    const result = await run({ action: "send", sessionKey: W_A2, message: "hello" });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: "Session send visibility is restricted to the current session tree (tools.sessions.visibility=tree).",
    });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a sandboxed session reaches only what it started, so not a sibling", async () => {
    resolutionTesting.setDepsForTest({ callGateway: (async () => ({ sessions: [] })) as never });
    const { run, deliver } = sendFrom(W_A1, { sandboxed: true });

    const result = await run({ action: "send", sessionKey: W_A2, message: "hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("an agent outside the sender's project is refused, in an arc as anywhere", async () => {
    const deliver = vi.fn();
    const run = createAgentChatRuntime(
      {
        agentSessionKey: W_A1,
        config: config(),
        callGateway: vi.fn() as never,
      },
      {
        deliverSessionInput: deliver,
        resolveAgentProjectScope: () => ({ projectId: "project-a", agentIds: new Set(["worker"]) }),
      },
    );

    const result = await run({ action: "send", sessionKey: MGR_B, message: "hello" });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: 'Agent "main" is not available in this Project. Use oc_agents_list to discover valid targets.',
    });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("the loop limit holds between any two sessions", async () => {
    const { run, deliver } = sendFrom(W_A1, { chainHop: TEAM_CHAT_MAX_CAUSAL_HOPS });

    const result = await run({ action: "send", sessionKey: W_B1, message: "ping" });

    expect(result.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit", hopsRemaining: 0 });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a session cannot message itself", async () => {
    const { run, deliver } = sendFrom(W_A1);

    const result = await run({ action: "send", sessionKey: W_A1, message: "note to self" });

    expect(result.details).toMatchObject({ status: "error", error: "Team chat cannot target the calling session." });
    expect(deliver).not.toHaveBeenCalled();
  });
});
