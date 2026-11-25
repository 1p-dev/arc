import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { TeamChatMessageDescriptor, TeamChatRecord } from "../../sessions/team-chat.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { HEADLINE_STAYS_HERE, keepHeadlineHere, POST_KEEPS_NO_HEADLINE } from "./headline-warnings.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import {
  closeTeamChatThreadStore,
  listPendingTeamChatPosts,
  openTeamChatThread,
  recordTeamChatRun,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

/**
 * A teammate message's headline on the paths that cannot carry it the whole way: a send to another instance
 * (this instance's copy keeps it and the sender is told it goes no further) and a post (no line for one, so the
 * sender is told). Neither is refused for it. The fixtures are `runtime.headline.test.ts`'s; the arms that answer
 * for another instance are stood in for, since what is pinned is what the runtime does with their answers.
 */

const arms = vi.hoisted(() => ({ remote: vi.fn(), hosted: vi.fn() }));
vi.mock("./remote-teammate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-teammate.js")>()),
  answerRemoteTeammateAction: arms.remote,
}));
vi.mock("./hosted-peer-send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./hosted-peer-send.js")>()),
  answerHostedPeerSend: arms.hosted,
}));

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-headline-paths-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  arms.remote.mockReset().mockResolvedValue({ kind: "local" });
  arms.hosted.mockReset().mockReturnValue({ kind: "local" });
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

function harness() {
  const gateway = vi.fn(async (_request: { method: string; params?: Record<string, unknown> }) => ({ ok: true }));
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config: config(), callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  return { gateway, execute, deliverSessionInput };
}

/** This instance's own copy of a message to the other side, as the arms answer with it. */
function outgoingCopy(message: string): TeamChatMessageDescriptor {
  const teamChat: TeamChatRecord = {
    threadId: "agent:main:main",
    fromAgentId: "main",
    fromSessionKey: "agent:main:main",
    toAgentId: "main",
    toSessionKey: "agent:main:main",
    deliveryMode: "wake",
    direction: "outgoing",
  };
  return { message, teamChat };
}

type Details = { warning?: string; teamChatMessages?: Array<{ teamChat: TeamChatRecord }> };

/** The two arms that answer for another instance, each with the send that reaches it. */
const ARMS = [
  {
    name: "an agent on a connected instance",
    answer: () =>
      arms.remote.mockResolvedValue({
        kind: "answered",
        payload: { status: "accepted", agentId: "acme-researcher", remote: true },
        teamChatMessages: [outgoingCopy("Can you check the numbers?")],
      }),
    send: { action: "send", agentId: "acme-researcher", message: "Can you check the numbers?" },
  },
  {
    name: "the other side of a shared chat",
    answer: () =>
      arms.hosted.mockReturnValue({
        kind: "answered",
        payload: { status: "accepted", remote: true, to: { name: "Sam" } },
        teamChatMessages: [outgoingCopy("Can you check the numbers?")],
        recipient: { name: "Sam" },
      }),
    send: { action: "send", message: "Can you check the numbers?" },
  },
] as const;

describe.each(ARMS)("a send to $name", ({ answer, send }) => {
  it("keeps the headline on this instance's copy and tells the sender it goes no further", async () => {
    answer();
    const { execute, gateway, deliverSessionInput } = harness();

    const result = await execute({ ...send, headline: " Numbers\ncheck wanted " });

    const details = result.details as Details;
    expect(result.details).toMatchObject({ status: "accepted", remote: true });
    expect(details.warning).toBe(HEADLINE_STAYS_HERE);
    expect(details.teamChatMessages?.[0]?.teamChat.headline).toBe("Numbers check wanted");
    // Nothing is opened or delivered on this instance: the arm answered for the other side.
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("says it was cut as well, when it was longer than a headline holds", async () => {
    answer();
    const { execute } = harness();

    const result = await execute({ ...send, headline: "w".repeat(75) });

    const details = result.details as Details;
    expect(details.teamChatMessages?.[0]?.teamChat.headline).toBe("w".repeat(60));
    expect(details.warning).toMatch(/cut to fit/u);
    expect(details.warning).toContain(HEADLINE_STAYS_HERE);
  });

  it("answers as it did when no headline, or a blank one, is given", async () => {
    answer();
    const { execute } = harness();

    for (const headline of [undefined, "", " \n "]) {
      const result = await execute({ ...send, ...(headline === undefined ? {} : { headline }) });
      const details = result.details as Details;
      expect(result.details, JSON.stringify(headline)).toMatchObject({ status: "accepted", remote: true });
      expect(details, JSON.stringify(headline)).not.toHaveProperty("warning");
      expect(details.teamChatMessages?.[0]?.teamChat, JSON.stringify(headline)).not.toHaveProperty("headline");
    }
  });

  it("still refuses a hostile headline by name, before the other instance is asked", async () => {
    answer();
    const { execute } = harness();

    const result = await execute({ ...send, headline: "ok\u0000bad" });

    expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(/^headline /u) });
    expect(arms.remote).not.toHaveBeenCalled();
    expect(arms.hosted).not.toHaveBeenCalled();
  });
});

describe("keepHeadlineHere", () => {
  it("puts its line after a warning the answer already holds", () => {
    const answered = {
      payload: { status: "accepted", warning: "May bill per use." },
      teamChatMessages: [outgoingCopy("hi")],
    };

    const kept = keepHeadlineHere(answered, { headline: "A line", warning: null });

    expect(kept.payload.warning).toBe(`May bill per use. ${HEADLINE_STAYS_HERE}`);
    expect(kept.teamChatMessages?.[0]?.teamChat.headline).toBe("A line");
    // The answer it was given is not changed.
    expect(answered.teamChatMessages[0]?.teamChat).not.toHaveProperty("headline");
  });

  it("only passes on the cut warning when no headline is left of it", () => {
    const kept = keepHeadlineHere(
      { payload: { status: "accepted" }, teamChatMessages: [outgoingCopy("hi")] },
      { headline: null, warning: "No headline was written." },
    );

    expect(kept.payload.warning).toBe("No headline was written.");
    expect(kept.teamChatMessages?.[0]?.teamChat).not.toHaveProperty("headline");
  });
});

describe("a post's headline", () => {
  function openPair() {
    const thread = openTeamChatThread({
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      createdBy: "agent:main:main",
    }).thread;
    recordTeamChatRun(thread.threadId, "prior-run");
    return thread;
  }

  it("is not kept, and the sender is told so; the post is still queued", async () => {
    const thread = openPair();
    const { execute } = harness();

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this on your next turn",
      headline: "Read on your next turn",
    });

    const details = result.details as Details;
    expect(result.details).toMatchObject({ status: "posted", sessionKey: thread.targetSessionKey });
    expect(details.warning).toBe(POST_KEEPS_NO_HEADLINE);
    expect(details.teamChatMessages?.[0]?.teamChat?.headline, "the sender's record has no headline").toBeUndefined();
    const queued = listPendingTeamChatPosts(thread.targetSessionKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.descriptor.teamChat?.headline, "nor does the queued one").toBeUndefined();
  });

  it("says nothing when none was given", async () => {
    const thread = openPair();
    const { execute } = harness();

    const result = await execute({ action: "post", threadId: thread.threadId, message: "Read this next turn" });

    expect(result.details).toMatchObject({ status: "posted" });
    expect(result.details).not.toHaveProperty("warning");
  });

  it("is still refused by name when it is hostile, and nothing is queued", async () => {
    const thread = openPair();
    const { execute } = harness();

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this next turn",
      headline: "a\u0007b",
    });

    expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(/^headline /u) });
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
  });
});
