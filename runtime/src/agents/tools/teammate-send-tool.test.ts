import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { __testing as turnChainTesting, recordTeamChatPairSend } from "../../sessions/team-chat-turn-chain.js";
import { buildTeamChatInboundSystemContext, TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing } from "../team-chat/runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "../team-chat/thread-store.js";
import { createTeammateSendTool } from "./teammate-send-tool.js";
import { createTeammateTool } from "./teammate-tool.js";
import { assertToolArguments } from "./tool-arguments.js";

/**
 * `teammate_send` is the send-only form of `teammate`, which a coding agent
 * holds in its place (Frank, 2026-11-11). It must be a narrower door to the
 * same send, not a second one: what reaches the target, and the route the
 * target is given for its answer, are what `teammate` with `action: "send"`
 * produces, and nothing but a send to an existing local session gets through.
 *
 * The real tools and the real runtime run here, with nothing mocked. Only the
 * last step is a stand-in: the session input queue a running gateway binds
 * (`setGatewaySessionInputRuntime`), which is where the runtime hands a
 * delivery over.
 */

const deliverSessionInput = vi.fn();

// The agents of team-chat/runtime.test.ts: which agent sends makes no
// difference to the path a send takes.
const config = {
  agents: { list: [{ id: "main" }, { id: "researcher" }] },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

const TARGET = "agent:researcher:main";
let tempDir = "";
let stores = 0;

/** A team-chat store with no thread in it, so each send is the first to its target. */
function freshStore() {
  closeTeamChatThreadStore();
  turnChainTesting.reset();
  stores += 1;
  setTeamChatDbPathForTests(path.join(tempDir, `team-chat-${stores}.db`));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "teammate-send-"));
  freshStore();
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  gateway.mockClear();
  deliverSessionInput.mockReset().mockImplementation(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const unused = async () => {
    throw new Error("a send only delivers");
  };
  setGatewaySessionInputRuntime({
    deliver: deliverSessionInput,
    ensureTarget: unused,
    cancel: unused,
    deliveryStatus: unused,
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  turnChainTesting.reset();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const gateway = vi.fn(async (request: { method: string }) => {
  // A label is resolved to its session; a send asks the gateway for nothing else that matters here.
  return request.method === "sessions.resolve" ? { key: TARGET } : { ok: true };
});
const options = { agentSessionKey: "agent:main:main", config, callGateway: gateway as never };

/** Ids and times differ between any two sends; everything else must not. */
function withoutIds(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry === "string") {
        return entry
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
          .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");
      }
      return typeof entry === "number" && entry > 1e12 ? "<time>" : entry;
    }),
  );
}

type Sent = { delivery: DeliverSessionInputParams; route: string | undefined; result: unknown };

/** One send through a tool into an empty store: the delivery, the route its target reads, and the tool's answer. */
async function sendThrough(tool: ReturnType<typeof createTeammateTool>, args: Record<string, unknown>): Promise<Sent> {
  freshStore();
  deliverSessionInput.mockClear();
  const result = await tool.execute("call-1", args);
  // First, so a refusal shows its reason and not only a delivery that never came.
  expect(result.details, JSON.stringify(result.details)).toMatchObject({ status: "accepted" });
  expect(deliverSessionInput).toHaveBeenCalledOnce();
  const [delivery] = deliverSessionInput.mock.calls[0] as [DeliverSessionInputParams];
  const record = delivery.input.kind === "user" ? delivery.input.teamChat?.record : undefined;
  return { delivery, route: buildTeamChatInboundSystemContext(record), result: result.details };
}

describe("a send through teammate_send", () => {
  it.each([
    { by: "sessionKey", target: { sessionKey: TARGET } },
    { by: "label", target: { label: "release-manager" } },
  ])("is the send teammate makes to the same session, named by $by", async ({ target }) => {
    const message = { message: "The build is green.", replyTo: ["reply-a"] };
    const viaTeammate = await sendThrough(createTeammateTool(options), { action: "send", ...target, ...message });
    const viaSendOnly = await sendThrough(createTeammateSendTool(options), { ...target, ...message });

    // The control: this is a real, accepted, waking delivery to the target,
    // steering it if it is active, with the sender's route attached.
    expect(viaTeammate.delivery).toMatchObject({
      sessionKey: TARGET,
      steerMode: "interrupt",
      idempotencyKey: "teammate:call-1",
      input: {
        kind: "user",
        text: "The build is green.",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
        teamChat: {
          record: { deliveryMode: "wake", direction: "incoming", replyTo: ["reply-a"], replyGuidance: true },
        },
      },
    });
    expect(viaTeammate.route).toContain('sessionKey="agent:main:main"');
    expect(viaTeammate.result).toMatchObject({
      status: "accepted",
      sessionKey: TARGET,
      hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1,
    });

    expect(withoutIds(viaSendOnly.delivery)).toEqual(withoutIds(viaTeammate.delivery));
    expect(withoutIds(viaSendOnly.route)).toEqual(withoutIds(viaTeammate.route));
    expect(withoutIds(viaSendOnly.result)).toEqual(withoutIds(viaTeammate.result));
  });

  it("carries a headline as teammate does, and says when it was cut", async () => {
    const args = { sessionKey: TARGET, message: "Done.", headline: "h".repeat(70) };
    const viaTeammate = await sendThrough(createTeammateTool(options), { action: "send", ...args });
    const viaSendOnly = await sendThrough(createTeammateSendTool(options), args);
    for (const sent of [viaTeammate, viaSendOnly]) {
      const record = sent.delivery.input.kind === "user" ? sent.delivery.input.teamChat?.record : undefined;
      expect(record?.headline).toBe("h".repeat(60));
      expect(sent.result).toMatchObject({ warning: expect.stringMatching(/headline/) });
    }
  });

  it("spends the pair limit as teammate does: the limit refuses it with no hop left", async () => {
    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatPairSend("agent:main:main", TARGET);
    }
    const args = { sessionKey: TARGET, message: "One more" };
    const viaTeammate = await createTeammateTool(options).execute("call-1", { action: "send", ...args });
    const viaSendOnly = await createTeammateSendTool(options).execute("call-1", args);

    expect(viaTeammate.details).toMatchObject({
      status: "error",
      hopsRemaining: 0,
      error: expect.stringMatching(/loop limit.*30 minutes/i),
    });
    expect(viaSendOnly.details).toEqual(viaTeammate.details);
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });
});

describe("what teammate_send refuses", () => {
  const send = { sessionKey: TARGET, message: "Hello" };

  it.each([
    { name: "a start", args: { action: "start", agentId: "researcher", title: "New chat", message: "Hello" } },
    { name: "a wait", args: { action: "wait", agentId: "researcher", hours: 2 } },
    { name: "a model for a session it cannot start", args: { ...send, model: "big" } },
  ])("$name: before the call runs, and by the tool itself", async ({ args }) => {
    const tool = createTeammateSendTool(options);
    // What a run does with the call before execute (pi-tool-definition-adapter.ts).
    expect(() => assertToolArguments(tool, args)).toThrow(/is not a parameter of teammate_send/);
    // And a caller that comes another way.
    const result = await tool.execute("call-1", args);
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("teammate_send only sends, and takes sessionKey, label, agentId or to"),
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    { name: "both a sessionKey and a label", args: { sessionKey: TARGET, label: "release-manager", message: "Hello" } },
    { name: "neither", args: { message: "Hello" } },
    { name: "a blank sessionKey", args: { sessionKey: "  ", message: "Hello" } },
    { name: "a sessionKey and a to", args: { sessionKey: TARGET, to: "c-7kq2", message: "Hello" } },
  ])("$name: the target is named exactly once", async ({ args }) => {
    const result = await createTeammateSendTool(options).execute("call-1", args);
    expect(result.details).toEqual({
      status: "error",
      error: "Name the target by sessionKey, label, agentId or to: exactly one of them.",
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it("an agentId of an agent here, as teammate refuses it on send: agentId is for a connected instance", async () => {
    // Frank, 2026-11-11, through the agent-profiles session: the two sends
    // across instances join teammate_send, and a local agentId stays refused.
    const result = await createTeammateSendTool(options).execute("call-1", { agentId: "researcher", message: "Hello" });
    expect(result.details).toEqual({
      status: "error",
      error:
        "agentId names an agent on a connected instance, and researcher is an agent here: name its session by sessionKey or label. To open a new chat with it, load teammate.",
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it("a to reaches teammate's own send as it is, so the shared chat's arm decides as it does for teammate", async () => {
    const args = { to: "c-7kq2", message: "Hello" };
    const viaSend = await createTeammateSendTool(options).execute("call-1", args);
    const viaTeammate = await createTeammateTool(options).execute("call-1", { action: "send", ...args });
    expect(viaSend.details).toEqual(viaTeammate.details);
  });

  it("a send with no message, in teammate's own words", async () => {
    const tool = createTeammateSendTool(options);
    expect(() => assertToolArguments(tool, { sessionKey: TARGET })).toThrow(/invalid_argument/);
    const result = await tool.execute("call-1", { sessionKey: TARGET, message: "  " });
    expect(result.details).toEqual({ status: "error", error: "message is required for send." });
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });
});

describe("the teammate_send schema", () => {
  const tool = createTeammateSendTool(options);
  const teammate = createTeammateTool(options);

  it("takes a target, a message and a correlation, and nothing of start or wait", () => {
    const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
    expect(tool.name).toBe("teammate_send");
    // The local targets, then teammate's two sends across instances (2026-11-11), and the headline (2026-11-23).
    expect(Object.keys(schema.properties)).toEqual([
      "sessionKey",
      "label",
      "agentId",
      "to",
      "message",
      "headline",
      // A take-over's confirm, its reason and quoted outside text (A-1127-14).
      "confirm",
      "reason",
      "quoted",
      "replyTo",
    ]);
    expect(schema.required).toEqual(["message"]);
    // Each is a parameter of teammate under the same name, so a call moves between the two.
    const teammateParameters = Object.keys((teammate.parameters as { properties: Record<string, unknown> }).properties);
    expect(teammateParameters).toEqual(expect.arrayContaining(Object.keys(schema.properties)));
  });

  it("says what teammate says about a send", () => {
    for (const sentence of [
      "Delivery is durable: an active target is interrupted or steered and an idle target starts a turn.",
      "Accepted sends report hopsRemaining for the causal chain.",
      "never narrate, repeat or announce one.",
    ]) {
      expect(teammate.description, sentence).toContain(sentence);
      expect(tool.description, sentence).toContain(sentence);
    }
    expect(tool.description).not.toMatch(/action=|\bstart\b|\bwait\b/);
  });

  // Every session that starts no others loads this in place of teammate, to
  // save the schema it pays for once loaded: teammate's is about 1,400 tokens.
  // It was 675 characters; the two sends across instances were to cost about
  // 100 tokens more, and the headline (2026-11-23) about 25 more. A new
  // parameter may need the ceiling raised; a longer sentence should not.
  it("costs at most 315 tokens, at four characters each, against over 1,000 for teammate", () => {
    const sizeOf = (entry: typeof tool) =>
      JSON.stringify({ name: entry.name, description: entry.description, parameters: entry.parameters }).length;
    expect(sizeOf(tool)).toBeLessThanOrEqual(1_260);
    expect(sizeOf(teammate)).toBeGreaterThan(4000);
  });
});
