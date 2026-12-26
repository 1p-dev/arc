/**
 * Wake now's turn belongs to whoever pressed it: the owner's own connection presses as the operator, any other page as
 * api. It gets a turn of its own. The join wake and the Always wake keep their own origins.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../../sessions/message-origin.js";

const rows = vi.hoisted(() => ({
  session: new Map<string, MessageOrigin>(),
  lastTurn: new Map<string, MessageOrigin>(),
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => rows.session.get(sessionKey),
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});

vi.mock("../../sessions/turn-start-transcript.js", () => ({
  readSessionTurnStartIsLatest: () => true,
  readSessionTurnStartCheck: () => ({ status: "matched" as const }),
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));

const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../../agents/pi-embedded-runner/run/session-last-turn.js");
const { systemInputProvenance } = await import("../../agents/session-input/system-input-provenance.js");
const { readTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { turnIsInside } = await import("../../sessions/message-origin.js");
const { shareMemberProvenance } = await import("../labels.js");
const { getShareRosterMember } = await import("../store-roster.js");
const { noteShareChatArrival, wakeShareChatNow } = await import("../wake.js");
const { MEMBER_ID, setupShareFilesWorld, T0 } = await import("./share-files.test-helpers.js");
const { deliverShareSystemWake } = await import("./wake-delivery.js");
const { shareAuthorityForConnection } = await import("../rpc.js");

type ShareFilesWorld = import("./share-files.test-helpers.js").ShareFilesWorld;
type DeliveredTurn = {
  sessionKey: string;
  idempotencyKey: string;
  steerMode?: string;
  input: { kind: "system"; type: string; text: string; origin?: MessageOrigin };
};

const OWNER = { kind: "operator" as const, connection: { personDriven: true, owner: true } };
const OTHER_PAGE = { kind: "operator" as const, connection: { personDriven: true, owner: false } };

let world: ShareFilesWorld | undefined;

beforeEach(() => {
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  world?.dispose();
  world = undefined;
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
});

function member() {
  const found = world ? getShareRosterMember(world.share().localId, MEMBER_ID) : null;
  if (!found) {
    throw new Error("no member");
  }
  return found;
}

/** A member's words wait on the card, and the chat's last turn was the member's. */
async function memberWasLast(how: "message" | "file note"): Promise<ShareFilesWorld> {
  const made = await setupShareFilesWorld();
  world = made;
  made.now.value = T0;
  await noteShareChatArrival({
    sessionKey: made.sessionKey,
    shareLocalId: made.share().localId,
    senderParticipantId: MEMBER_ID,
    kind: how === "message" ? "message" : "send",
    steered: false,
  });
  recordSessionLastTurn({
    sessionKey: made.sessionKey,
    prompt: "Quarterly report",
    ...(how === "message"
      ? { inputProvenance: shareMemberProvenance(made.share().shareId, member()) }
      : { messageOrigin: "remote" }),
  } as unknown as Parameters<typeof recordSessionLastTurn>[0]);
  return made;
}

function wakeTurns(made: ShareFilesWorld): DeliveredTurn[] {
  return made.effects.turns.filter(
    (turn) => (turn as unknown as DeliveredTurn).input?.type === "share-wake",
  ) as unknown as DeliveredTurn[];
}

function turnOf(turn: DeliveredTurn) {
  return readTurnOrigin({
    sessionKey: turn.sessionKey,
    ...systemInputProvenance(turn.input as never),
    inputSystemEntry: { type: turn.input.type, text: turn.input.text, idempotencyKey: turn.idempotencyKey } as never,
  });
}

describe("Wake now's turn", () => {
  it.each(["message", "file note"] as const)(
    "is the owner's when the owner presses it after a member's %s, and gets a turn of its own",
    async (how) => {
      const made = await memberWasLast(how);
      await expect(wakeShareChatNow({ authority: OWNER, sessionKey: made.sessionKey })).resolves.toMatchObject({
        ok: true,
        delivered: true,
      });
      const [turn] = wakeTurns(made);
      expect(turn?.steerMode).toBe("defer");
      const origin = turnOf(turn);
      expect(origin.origin).toBe("operator");
      expect(turnIsInside(origin)).toBe(true);
    },
  );

  it("is not the owner's when another person-driven connection presses it", async () => {
    const made = await memberWasLast("message");
    await wakeShareChatNow({ authority: OTHER_PAGE, sessionKey: made.sessionKey });
    const [turn] = wakeTurns(made);
    const origin = turnOf(turn);
    expect(origin.origin).toBe("api");
    expect(turnIsInside(origin)).toBe(false);
  });

  it("cannot be pressed by an agent or a connection that is not a person's", async () => {
    const made = await memberWasLast("message");
    const agent = { kind: "agent" as const, agentId: "main", sessionKey: made.sessionKey };
    const cli = { kind: "operator" as const, connection: { personDriven: false, owner: true } };
    for (const authority of [agent, cli]) {
      await expect(wakeShareChatNow({ authority, sessionKey: made.sessionKey })).resolves.toMatchObject({
        ok: false,
        code: "human_confirmation_required",
      });
    }
    expect(wakeTurns(made)).toEqual([]);
  });
});

describe("Wake now's words", () => {
  it("name the operator when the operator pressed it", async () => {
    const made = await memberWasLast("message");
    await wakeShareChatNow({ authority: OWNER, sessionKey: made.sessionKey });
    expect(wakeTurns(made)[0]?.input.text).toContain("The operator pressed Wake now");
  });

  it("name a connected page, not the operator, when another page pressed it", async () => {
    const made = await memberWasLast("message");
    await wakeShareChatNow({ authority: OTHER_PAGE, sessionKey: made.sessionKey });
    const text = wakeTurns(made)[0]?.input.text;
    expect(text).toContain("Wake now was pressed on a connected page");
    expect(text).not.toContain("The operator pressed");
  });
});

describe("whose press a connection is", () => {
  type Client = Parameters<typeof shareAuthorityForConnection>[0];
  const connection = (mode: string, scopes: string[], internal?: Record<string, unknown>) =>
    ({
      connect: { client: { id: "control-ui", mode }, scopes },
      ...(internal ? { internal } : {}),
    }) as unknown as Client;

  it.each([
    {
      name: "the operator's own web page, with admin",
      client: connection("ui", ["operator.admin", "operator.write"]),
      expected: "operator",
    },
    {
      name: "the operator's phone app, with admin",
      client: connection("webchat", ["operator.admin"]),
      expected: "operator",
    },
    { name: "a page with write but no admin", client: connection("ui", ["operator.write"]), expected: "api" },
    {
      name: "an API key that declares a page, even with admin",
      client: connection("ui", ["operator.admin"], { apiKeyCaller: { scopes: [] } }),
      expected: "api",
    },
  ] as const)("$name presses as $expected", async ({ client, expected }) => {
    const made = await memberWasLast("message");
    const authority = shareAuthorityForConnection(client);
    await expect(wakeShareChatNow({ authority, sessionKey: made.sessionKey })).resolves.toMatchObject({
      ok: true,
      delivered: true,
    });
    const [turn] = wakeTurns(made);
    expect(turnOf(turn).origin).toBe(expected);
  });
});

describe("the other wakes keep their own origins", () => {
  it("the join wake carries no operator stamp", async () => {
    const made = await memberWasLast("message");
    await deliverShareSystemWake({ sessionKey: made.sessionKey, reason: "joined", idempotencyKey: "join-1" });
    const [turn] = wakeTurns(made);
    expect(turn?.input).not.toHaveProperty("origin");
  });

  it("the Always wake still comes through the share door as the member", async () => {
    const made = await memberWasLast("message");
    const { deliverShareRemoteWake } = await import("./wake-delivery.js");
    await deliverShareRemoteWake({
      sessionKey: made.sessionKey,
      shareLocalId: made.share().localId,
      senderParticipantId: MEMBER_ID,
      now: T0,
    });
    const door = made.effects.doors[0] as { input: { inputProvenance?: { kind?: string } } } | undefined;
    expect(door?.input.inputProvenance?.kind).toBe("remote_peer");
    expect(wakeTurns(made)).toEqual([]);
  });
});
