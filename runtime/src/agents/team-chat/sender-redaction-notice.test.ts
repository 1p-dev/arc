import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { PlacementAnswer } from "../../teams/placement/types.js";
import {
  queueTeamChatPost,
  SENDER_REDACTION_NOTICE,
  senderRedactionFields,
  startTeamChatExchange,
  type TeamChatRuntimeDeps,
} from "./runtime-thread.js";
import { resolveStartTeam } from "./start-team.js";
import type { AgentChatToolContext } from "./target.js";
import {
  closeTeamChatThreadStore,
  getTeamChatPost,
  openTeamChatThread,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

const LEAD = "agent:lead:aa:lead-1";
const PEER = "agent:reviewer:subagent:a2a-peer-1";

let tempDir = "";
const entries = new Map<string, SessionEntry>();

function makeContext(requesterSessionKey: string): AgentChatToolContext {
  return {
    requesterAgentId: "lead",
    requesterSessionKey,
    cfg: {},
    a2aPolicy: { isAllowed: () => true },
    loadSessionEntry: (sessionKey: string) => ({
      cfg: {},
      storePath: "",
      store: {},
      canonicalKey: sessionKey,
      entry: entries.get(sessionKey),
    }),
  } as unknown as AgentChatToolContext;
}

type DeliveredCall = { input?: { text?: string } };

function makeDeps(
  deliverSpy: ReturnType<typeof vi.fn<(req: DeliveredCall) => Promise<{ status: "accepted"; deliveryId: string }>>>,
  placeAnswer?: PlacementAnswer,
): TeamChatRuntimeDeps {
  return {
    deliverSessionInput: deliverSpy,
    arcTeams: { read: () => undefined },
    labelTakeover: {
      carryInputs: vi.fn(async () => ({ carried: 0, skipped: 0 })),
    },
    resolveAgentProjectScope: () => ({ projectId: "proj-1", agentIds: new Set(["lead", "reviewer"]) }),
    teams: {
      list: () => [],
      writeSessionTeam: () => {},
      place: vi.fn(
        async () =>
          placeAnswer ?? {
            ok: true as const,
            outcome: {
              scope: { among: "any" as const, teams: [], candidates: [], notInProject: [], wider: [] },
              decidedBy: "fallback" as const,
              next: [],
              fallback: { reason: "no-candidates" as const },
            },
          },
      ),
    },
  } as unknown as TeamChatRuntimeDeps;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-sender-redaction-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  entries.clear();
  entries.set(LEAD, { sessionId: "lead-s", updatedAt: 1 } as SessionEntry);
  entries.set(PEER, { sessionId: "peer-s", updatedAt: 1, spawnedBy: LEAD } as SessionEntry);
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("sender redaction notice in team chat", () => {
  const secretValue = ["hunt", "er2", "-", "99"].join("");
  const secretMessage = `New password: ${secretValue}`;
  const plainMessage = "Plain status update with nothing sensitive.";

  it("formats sender redaction fields only when redacted and never reveals hidden text", () => {
    expect(senderRedactionFields(true)).toEqual({
      redacted: true,
      redactionNote:
        "Some words in this message looked like a secret and were hidden before delivery. If they weren't one, say it in other words.",
    });
    expect(senderRedactionFields(false)).toEqual({});
    expect(senderRedactionFields(undefined)).toEqual({});
  });

  it("delivers a message that holds a password as it was written, and marks nothing", async () => {
    const deliver = vi.fn(async (_req: DeliveredCall) => ({ status: "accepted" as const, deliveryId: "d-1" }));
    const deps = makeDeps(deliver);
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "reviewer",
      targetSessionKey: PEER,
      createdBy: LEAD,
    }).thread;
    const oriented = {
      thread,
      senderAgentId: "lead",
      senderSessionKey: LEAD,
      recipientAgentId: "reviewer",
      recipientSessionKey: PEER,
      firstContact: false,
    };

    const passwordRes = await startTeamChatExchange({
      oriented,
      message: secretMessage,
      context: makeContext(LEAD),
      options: {},
      deps,
      chain: { id: "c1", hop: 1 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(passwordRes.ok).toBe(true);
    if (passwordRes.ok) {
      expect(passwordRes.exchange.redacted).toBeUndefined();
    }
    expect(deliver.mock.calls[0]?.[0]?.input?.text).toBe(secretMessage);

    const plainRes = await startTeamChatExchange({
      oriented,
      message: plainMessage,
      context: makeContext(LEAD),
      options: {},
      deps,
      chain: { id: "c1", hop: 2 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(plainRes.ok).toBe(true);
    if (plainRes.ok) {
      expect(plainRes.exchange.redacted).toBeUndefined();
    }
    expect(deliver.mock.calls[1]?.[0]?.input?.text).toBe(plainMessage);
  });

  it("queues a post that holds a password as it was written, and marks nothing", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "reviewer",
      targetSessionKey: PEER,
      createdBy: LEAD,
    }).thread;
    const oriented = {
      thread,
      senderAgentId: "lead",
      senderSessionKey: LEAD,
      recipientAgentId: "reviewer",
      recipientSessionKey: PEER,
      firstContact: false,
    };

    const passwordPost = await queueTeamChatPost({
      oriented,
      message: secretMessage,
      context: makeContext(LEAD),
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
      postId: "post-password",
    });
    expect(passwordPost.ok).toBe(true);
    if (passwordPost.ok) {
      expect(passwordPost.exchange.redacted).toBeUndefined();
      expect(getTeamChatPost(passwordPost.postId)?.descriptor.message).toBe(secretMessage);
    }

    const plainPost = await queueTeamChatPost({
      oriented,
      message: plainMessage,
      context: makeContext(LEAD),
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
      postId: "post-plain",
    });
    expect(plainPost.ok).toBe(true);
    if (plainPost.ok) {
      expect(plainPost.exchange.redacted).toBeUndefined();
      expect(getTeamChatPost(plainPost.postId)?.descriptor.message).toBe(plainMessage);
    }

    const replayedPassword = await queueTeamChatPost({
      oriented,
      message: secretMessage,
      context: makeContext(LEAD),
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
      postId: "post-password",
    });
    expect(replayedPassword.ok).toBe(true);
    if (replayedPassword.ok) {
      expect(replayedPassword.exchange.redacted).toBeUndefined();
    }

    const replayedPlain = await queueTeamChatPost({
      oriented,
      message: plainMessage,
      context: makeContext(LEAD),
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
      postId: "post-plain",
    });
    expect(replayedPlain.ok).toBe(true);
    if (replayedPlain.ok) {
      expect(replayedPlain.exchange.redacted).toBeUndefined();
    }
  });

  it("reports redaction on not_placed start-team results when the placement brief was redacted", async () => {
    const deliver = vi.fn(async (_req: DeliveredCall) => ({ status: "accepted" as const, deliveryId: "d-3" }));
    const deps = makeDeps(deliver);

    const redactedStart = await resolveStartTeam({
      args: { message: secretMessage },
      context: makeContext(LEAD),
      deps,
      options: {},
    });
    expect(redactedStart.ok).toBe(false);
    if (!redactedStart.ok) {
      expect(redactedStart.result.details).toMatchObject({
        status: "not_placed",
        redacted: true,
        redactionNote: SENDER_REDACTION_NOTICE,
      });
      expect(JSON.stringify(redactedStart.result.details)).not.toContain(secretValue);
    }

    const plainStart = await resolveStartTeam({
      args: { message: plainMessage },
      context: makeContext(LEAD),
      deps,
      options: {},
    });
    expect(plainStart.ok).toBe(false);
    if (!plainStart.ok) {
      expect(plainStart.result.details).toMatchObject({ status: "not_placed" });
      expect(plainStart.result.details).not.toHaveProperty("redacted");
      expect(plainStart.result.details).not.toHaveProperty("redactionNote");
    }
  });
});
