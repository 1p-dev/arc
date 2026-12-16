import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { stampHelperOwnerAuthority } from "../helper-owner-authority.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";

/**
 * `teammate` start from the operator's own chat carries the owner flag to the chat it creates, before its
 * tools are handed over and before its first message, so a helper the operator's chat starts keeps `nodes` on a
 * paired computer. A start from any other turn carries nothing.
 */

// What the starter session's own record says of its latest turn, when no run speaks for it: the real reader unless
// a test seeds it, so the no-run guard is proven against a session whose latest turn reads as the operator's.
const notice = vi.hoisted(() => ({ origin: undefined as TurnOrigin | undefined }));
vi.mock("../turn-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../turn-origin.js")>();
  return {
    ...actual,
    noticeTurnForSession: (sessionKey: string | undefined) => notice.origin ?? actual.noticeTurnForSession(sessionKey),
  };
});

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

const STARTER = "agent:main:aa:00000000-0000-4000-8000-0000000000aa";

let tempDir = "";
let runCounter = 0;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-owner-flag-"));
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
  resetRunTurnOriginsForTest();
  notice.origin = undefined;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "worker" }] },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

type Starter = {
  origin?: TurnOrigin;
  senderIsOwner?: boolean;
  source?: SessionOwnerAuthoritySource;
  stampThrows?: boolean;
};

function harness(starter: Starter) {
  const operations: string[] = [];
  const gateway = vi.fn(async (request: { method: string }) => {
    operations.push(`gateway:${request.method}`);
    return { ok: true };
  });
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => {
    operations.push("deliver");
    return { deliveryId: "delivery-1", status: "queued" as const };
  });
  const applySessionHandOver = vi.fn(async () => {
    operations.push("hand-over");
    return { ok: true as const };
  });
  // The real decision, with the store write recorded instead of made.
  const stamped: string[] = [];
  const stamp = vi.fn(async (params: { storePath: string; sessionKey: string }) => {
    operations.push("owner-flag");
    if (starter.stampThrows) {
      throw new Error("store write failed");
    }
    stamped.push(params.sessionKey);
    return true;
  });
  let runId: string | undefined;
  if (starter.origin) {
    runId = `run-owner-flag-${(runCounter += 1)}`;
    holdRunTurnOrigin(runId, starter.origin, STARTER);
  }
  const execute = createAgentChatRuntime(
    {
      agentSessionKey: STARTER,
      config,
      callGateway: gateway as never,
      ...(runId ? { runId } : {}),
      senderIsOwner: starter.senderIsOwner,
      ownerAuthoritySource: starter.source,
    },
    {
      deliverSessionInput,
      applySessionHandOver: applySessionHandOver as never,
      inheritSessionProjectId: vi.fn(() => "default"),
      stampHelperOwnerAuthority: (params) =>
        stampHelperOwnerAuthority(params, { storePathFor: () => path.join(tempDir, "sessions.json"), stamp }),
    },
  );
  return { execute, stamped, stamp, operations };
}

const start = {
  action: "start",
  agentId: "worker",
  title: "Speed check on the paired PC",
  message: "Measure Sidekick speed on the paired computer.",
  tools: ["nodes"],
};

// An outside turn may start a teammate but hand it nothing (`runtime.ts`, the outside-turn hand-over refusal), so the
// outside starts below carry no tools, pins or skills: they still reach the chat's creation and the owner-flag decision.
const { tools: _tools, ...bareStart } = start;

describe("teammate start carries the operator's owner flag to the chat it creates", () => {
  it("from the operator's own chat: stamped before its tools are handed over and before its first message", async () => {
    const { execute, stamped, operations } = harness({
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
      source: "connection",
    });

    const result = await execute(start);

    expect(result.details).toMatchObject({ status: "accepted" });
    const helperKey = (result.details as { sessionKey: string }).sessionKey;
    expect(stamped).toEqual([helperKey]);
    expect(operations.indexOf("owner-flag")).toBeGreaterThan(operations.indexOf("gateway:sessions.patch"));
    expect(operations.indexOf("hand-over")).toBeGreaterThan(operations.indexOf("owner-flag"));
    expect(operations.indexOf("deliver")).toBeGreaterThan(operations.indexOf("owner-flag"));
  });

  it("from a helper that carries the flag itself (owner by its stamp, inside origin): one hop further", async () => {
    const { execute, stamped } = harness({
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
      source: "session-stamp",
    });

    const result = await execute(start);

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(stamped).toHaveLength(1);
  });

  it.each<[string, Starter]>([
    ["a phone call", { origin: { origin: "phone", passedOn: false }, senderIsOwner: true, source: "connection" }],
    ["a channel stranger", { origin: { origin: "direct", passedOn: false }, senderIsOwner: false, source: "none" }],
    [
      "work a channel contact's turn passed on",
      { origin: { origin: "direct", passedOn: true }, senderIsOwner: true, source: "session-stamp" },
    ],
    [
      "a hosted chat's owner turn",
      { origin: { origin: "remote", passedOn: false }, senderIsOwner: true, source: "owner-turn" },
    ],
    [
      "the owner's own message in a group, contact or sandboxed agent's chat",
      {
        origin: { origin: "operator", passedOn: false, sessionRefused: true },
        senderIsOwner: true,
        source: "connection",
      },
    ],
  ])("from %s: the new chat starts without it", async (_label, starter) => {
    const { execute, stamp, operations } = harness(starter);

    await execute(bareStart);

    // The chat was made, so the start reached the decision and it said no.
    expect(operations).toContain("gateway:sessions.patch");
    expect(stamp).not.toHaveBeenCalled();
  });

  it.each<[string, Starter]>([
    [
      "a harness under its owner switch",
      { origin: { origin: "operator", passedOn: false }, senderIsOwner: true, source: "delegated" },
    ],
    [
      "a non-owner turn inside the tree",
      { origin: { origin: "operator", passedOn: false }, senderIsOwner: false, source: "none" },
    ],
  ])("from %s (inside, with its tools): the new chat starts without it", async (_label, starter) => {
    const { execute, stamp, operations } = harness(starter);

    await execute(start);

    expect(operations).toContain("gateway:sessions.patch");
    expect(stamp).not.toHaveBeenCalled();
  });

  it("from an outside turn that names tools to hand over: refused before any chat is made, so nothing is stamped", async () => {
    const { execute, stamp, operations } = harness({
      origin: { origin: "phone", passedOn: false },
      senderIsOwner: true,
      source: "connection",
    });

    const result = await execute(start);

    expect(result.details).toMatchObject({ status: "forbidden", code: "outside_turn" });
    expect(operations).not.toContain("gateway:sessions.patch");
    expect(stamp).not.toHaveBeenCalled();
  });

  it("from a tool with no run behind it: never, even when its session's latest turn reads as the operator's", async () => {
    notice.origin = { origin: "operator", passedOn: false };
    const { execute, stamp, operations } = harness({ senderIsOwner: true, source: "connection" });

    await execute(start);

    expect(operations).toContain("gateway:sessions.patch");
    expect(stamp).not.toHaveBeenCalled();
  });

  it("when the stamp write fails: the chat still starts and gets its first message, without the flag", async () => {
    const { execute, stamped, operations } = harness({
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
      source: "connection",
      stampThrows: true,
    });

    const result = await execute(start);

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(operations).toContain("owner-flag");
    expect(operations).toContain("deliver");
    expect(operations).not.toContain("gateway:sessions.delete");
    expect(stamped).toEqual([]);
  });
});
