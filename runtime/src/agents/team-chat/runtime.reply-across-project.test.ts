import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, openTeamChatThread, setTeamChatDbPathForTests } from "./thread-store.js";

/**
 * A session answers whoever wrote to it, in whatever project that one sits
 * (A-1125-63). The project rule says a session reaches the agents linked to its
 * own project; a chat in "Harness Testing", which links neither the lead's
 * agent nor Ops', could be written to by them and could not write back. A
 * reply is to a session that opened a team chat thread to this one (the other
 * side passed its own project check when it wrote), or that started this one.
 * A first message, or one to a session that never wrote and did not start this
 * one, stays refused.
 */

const LEAD = "agent:arc-manager:subagent:lead";
const OPS = "agent:ops-manager:subagent:ops";
const SESSION = "agent:main:aa:tester";
/** A session the lead started and that no thread was ever opened to: a harness start, a relay. */
const STARTED = "agent:main:aa:started-by-lead";
/** A session nobody started and nobody wrote to, but another chat was written to. */
const PLAIN = "agent:main:aa:plain";
const STRANGER = "agent:researcher:main";

const ROWS: Record<string, Partial<SessionEntry>> = {
  [LEAD]: {},
  [OPS]: {},
  [STRANGER]: {},
  // A session in the test project, started by the lead (it names the lead as its lead).
  [SESSION]: { spawnedBy: LEAD, parentSessionKey: LEAD },
  [STARTED]: { spawnedBy: LEAD, reportsTo: LEAD },
  [PLAIN]: {},
};

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-reply-project-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): PlayerOneConfig {
  return {
    agents: {
      list: [{ id: "main" }, { id: "arc-manager" }, { id: "ops-manager" }, { id: "researcher" }, { id: "coder" }],
    },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

/** `senderKey` in a project that links only `linked` (as Harness Testing links neither arc-manager nor ops-manager). */
function sendFrom(senderKey: string, linked: string[] = ["main", "coder"]) {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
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
      config: config(),
      callGateway: vi.fn(async () => {
        throw new Error("unexpected gateway call");
      }) as never,
      loadSessionEntry: loadSessionEntry as never,
    },
    {
      deliverSessionInput: deliver,
      resolveAgentProjectScope: ({ requesterAgentId }) => ({
        projectId: "harness-testing",
        agentIds: new Set([requesterAgentId, ...linked]),
      }),
    },
  );
  return { run, deliver };
}

/** A thread the other session opened to this one: it wrote first. */
function wroteTo(from: string, fromAgentId: string, to: string, toAgentId: string) {
  openTeamChatThread({
    kind: "explicit",
    requesterAgentId: fromAgentId,
    requesterSessionKey: from,
    targetAgentId: toAgentId,
    targetSessionKey: to,
    createdBy: from,
  });
}

describe("a session answers the session that wrote to it", () => {
  it("replies to a sender whose agent its own project does not link, by session key", async () => {
    wroteTo(LEAD, "arc-manager", SESSION, "main");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", sessionKey: LEAD, message: "Test finished: all green." });

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: LEAD });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("replies to a second writer the same way, each on its own thread", async () => {
    wroteTo(LEAD, "arc-manager", SESSION, "main");
    wroteTo(OPS, "ops-manager", SESSION, "main");
    const { run } = sendFrom(SESSION);

    expect((await run({ action: "send", sessionKey: OPS, message: "Runner note received." })).details).toMatchObject({
      status: "accepted",
    });
    expect((await run({ action: "send", sessionKey: LEAD, message: "And for you." })).details).toMatchObject({
      status: "accepted",
    });
  });

  it("replies to the session that started it, though no thread was ever opened (a harness start, a manager_respond relay)", async () => {
    const { run, deliver } = sendFrom(STARTED);

    const result = await run({ action: "send", sessionKey: LEAD, message: "Running the probe now." });

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: LEAD });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe("what stays refused", () => {
  it("a first message to a session that never wrote to it", async () => {
    wroteTo(LEAD, "arc-manager", "agent:main:aa:someone-else", "main");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", sessionKey: STRANGER, message: "Hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(String((result.details as { error?: string }).error)).toMatch(/is not available in this Project/);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a message to a session that wrote to someone else, not to it", async () => {
    wroteTo(OPS, "ops-manager", "agent:main:aa:someone-else", "main");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", sessionKey: OPS, message: "Hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("starting a chat with the writer's agent by agent id: a start is a first message", async () => {
    wroteTo(LEAD, "arc-manager", SESSION, "main");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "start", agentId: "arc-manager", message: "A new chat" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a send by agent id to the writer's agent, not its session: the route is the session key", async () => {
    wroteTo(LEAD, "arc-manager", SESSION, "main");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", agentId: "arc-manager", message: "Hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a thread the other session opened to a different session of mine grants nothing here", async () => {
    wroteTo(LEAD, "arc-manager", "agent:main:aa:other-chat", "main");
    const { run, deliver } = sendFrom(PLAIN);

    const result = await run({ action: "send", sessionKey: LEAD, message: "Hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a thread I opened to the other session grants no reply route in the other direction by itself", async () => {
    // Opened by this session TO the lead: it passed this session's own project check then, which no longer holds.
    wroteTo(SESSION, "main", STRANGER, "researcher");
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", sessionKey: STRANGER, message: "Hello again" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("a session that did not start this one is not its lead", async () => {
    const { run, deliver } = sendFrom(SESSION);

    const result = await run({ action: "send", sessionKey: OPS, message: "Hello" });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(deliver).not.toHaveBeenCalled();
  });
});
