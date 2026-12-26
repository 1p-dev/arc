/**
 * Whose turn the join wake starts, and which tools it may use. The ask, its record, the owner's acceptance, the chat,
 * the turn's origin and the outside-turn gate are the real ones; the owner's answers are signed with its own key, and
 * only the hand-off to the queue is recorded.
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestKeys, type A2aTestKeys } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import {
  recordSessionLastTurn,
  resetSessionLastTurnsForTests,
} from "../../agents/pi-embedded-runner/run/session-last-turn.js";
import {
  holdRunOperatorText,
  holdRunOperatorTypedText,
  RUN_OPERATOR_WORDS_WHERE,
} from "../../agents/run-operator-text.js";
import { systemInputProvenance } from "../../agents/session-input/system-input-provenance.js";
import { checkOutsideTurnToolCall } from "../../agents/tools/policy/outside-turn-gate.js";
import { createShareTool } from "../../agents/tools/share/index.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { clearConfigCache } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { holdShareAskLink, shareAskLinkDigest } from "../../permission-requests/share-ask-links.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createMemberShareChat } from "../chat.js";
import { setShareTransportForTests } from "../client.js";
import { settleShareDeliveries } from "../deliveries.js";
import { leaveMemberShare } from "../membership.js";
import { OPERATOR_JOIN_TTL_MS } from "../operator-join.js";
import { receiveRosterOnMember, receiveShareRefusal } from "../roster-receive.js";
import { buildRosterBody, signRoster } from "../roster.js";
import { shareAuthorityForConnection } from "../rpc.js";
import { askToJoin } from "../service.js";
import { shareUuid } from "../sharing.test-helpers.js";
import { getShareRosterMember } from "../store-roster.js";
import { getShareByLocalId, updateShare } from "../store.js";
import type { ShareAuthority } from "../types.js";
import { wakeShareChatNow } from "../wake.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { readShareChatBudget } from "./budget-store.js";
import { setShareFilesConsumer, shareFilesConsumer } from "./consumer-instance.js";
import { setShareFilesDepsForTests, shareFilesDeps } from "./deps.js";
import { installShareFiles, uninstallShareFiles } from "./install.js";
import { finishShareJoinWakesOnTurnEnd } from "./join-wake.js";
import {
  landAcceptedSet,
  memberAnnouncement,
  SHARE_AGENT,
  setupShareFilesWorld,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";
import { readShareChatWakeState } from "./wake-state.js";

vi.mock("../../channels/operator/registry.js", () => ({
  askOperator: vi.fn(async () => ({
    requestId: "bell",
    token: "t",
    notifiedChannels: [],
    failedChannels: [],
    deduplicated: false,
  })),
  cancelOperatorRequestByDedupeKey: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../faces.js", () => ({ fetchShareMemberFace: vi.fn(async () => {}) }));

const LINK = `https://owner.example/__a2a__/join/${"T".repeat(43)}`;
const TOOLS = ["read", "write", "share"] as const;
const OWNER_PID = shareUuid();
const SELF_PID = shareUuid();

type Client = Parameters<typeof shareAuthorityForConnection>[0];
const connection = (mode: string, scopes: string[], internal?: Record<string, unknown>) =>
  shareAuthorityForConnection({
    connect: { client: { id: "control-ui", mode }, scopes },
    ...(internal ? { internal } : {}),
  } as unknown as Client);

const OPERATOR = connection("ui", ["operator.admin", "operator.write"]);
const CARD: ShareAuthority = { kind: "decision", requestId: "card-1", approvedByOperator: true };
const OTHER_PAGE = connection("ui", ["operator.write"]);
const API_KEY = connection("ui", ["operator.admin"], { apiKeyCaller: { scopes: [] } });
const OTHER_APPROVAL: ShareAuthority = { kind: "decision", requestId: "card-2" };

let world: ShareFilesWorld;
let owner: A2aTestKeys;
let shareId: string;
let rosterNumber: number;

beforeEach(async () => {
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  world = await setupShareFilesWorld({ role: "member" });
  setSessionsDbPathForTests(path.join(world.env.directory, "sessions.db"));
  clearConfigCache();
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://me.example";
  owner = createA2aTestKeys();
  shareId = shareUuid();
  rosterNumber = 0;
  // The other installation answers every ask with the same request id.
  const requestId = shareUuid();
  setShareTransportForTests(
    async () =>
      new Response(
        JSON.stringify({
          v: 1,
          state: "waiting",
          requestId,
          shareId,
          owner: { keyId: owner.keyId, publicKey: owner.publicKey },
        }),
        { status: 200 },
      ),
  );
  const recording = shareFilesConsumer();
  installShareFiles();
  // The world's recording component stands in for the transfer component the gateway would build.
  setShareFilesConsumer(recording);
});

afterEach(async () => {
  await settleShareDeliveries();
  uninstallShareFiles();
  resetPermissionRequestsForTests();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  world.dispose();
  clearConfigCache();
});

/** A chat of the share's agent whose last turn was the operator's. */
async function chatInUse(): Promise<string> {
  const sessionKey = await createMemberShareChat({ agentId: SHARE_AGENT, title: "Lease" });
  recordSessionLastTurn({
    sessionKey,
    sessionId: loadSessionEntry(sessionKey).entry?.sessionId,
    prompt: "Look at this.",
    inputProvenance: { kind: "external_user", origin: "operator" },
  } as Parameters<typeof recordSessionLastTurn>[0]);
  return sessionKey;
}

/** The ask, from a chat or from the Sharing page, which is no chat. Answers the share's local id. */
async function ask(authority: ShareAuthority, sessionKey?: string): Promise<string> {
  const asked = await askToJoin(
    authority,
    {
      link: LINK,
      agentId: SHARE_AGENT,
      ...(sessionKey ? { sessionKey } : {}),
    },
    T0,
  );
  if (!asked.ok) {
    throw new Error(asked.code);
  }
  return asked.share.localId;
}

/** The owner's next signed roster: in `state`, naming this instance unless it was removed. */
function ownerRoster(state: "active" | "ended" = "active", namesSelf = true) {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no instance identity");
  }
  rosterNumber += 1;
  const member = (keys: { keyId: string; publicKey: string }, participantId: string, isOwner: boolean) => ({
    participantId,
    keyId: keys.keyId,
    publicKey: keys.publicKey,
    address: isOwner ? "https://owner.example" : "https://me.example",
    profile: { displayName: isOwner ? "Felix" : "Jake", installation: "Legal" },
    agent: { name: "Assistant" },
    joinedAt: 1,
    isOwner,
  });
  return signRoster(
    buildRosterBody({
      shareId,
      number: rosterNumber,
      state,
      name: "Lease",
      issuedAt: 1,
      expiresAt: null,
      ownerParticipantId: OWNER_PID,
      ownerKeyId: owner.keyId,
      members: [member(owner, OWNER_PID, true), ...(namesSelf ? [member(identity.identity, SELF_PID, false)] : [])],
      documents: [{ filename: "lease.md", state: "on" }],
    }),
    owner.privateKeyPem,
  );
}

function shareNow(localId: string) {
  const share = getShareByLocalId(localId);
  if (!share) {
    throw new Error("no share");
  }
  return share;
}

async function ownerSends(localId: string, state: "active" | "ended" = "active", namesSelf = true) {
  return await receiveRosterOnMember({ share: shareNow(localId), signed: ownerRoster(state, namesSelf), now: T0 });
}

/** The owner offers its document as a new member's first file; the answer lands it. */
async function ownerOffers(localId: string): Promise<() => Promise<void>> {
  const share = shareNow(localId);
  const sender = getShareRosterMember(localId, OWNER_PID);
  if (!sender) {
    throw new Error("no owner on the roster");
  }
  const announced = memberAnnouncement(world, { reason: "join", filename: "lease.md", builtOnSha256: null });
  const answer = await receiveShareSend({ share, sender, body: announced.body });
  if (!answer.ok) {
    throw new Error(answer.reason);
  }
  landAcceptedSet(world, announced.setId, announced.content);
  return () => settleInboundShareSet(announced.setId);
}

async function filesLand(localId: string): Promise<void> {
  await (
    await ownerOffers(localId)
  )();
}

/** What waits on the chat's card, by file name. */
function card(localId: string): string[] {
  const cards = readShareChatWakeState(chatOf(localId))?.cards ?? [];
  return cards.flatMap((entry) => entry.sends.map((send) => send.filename));
}

function chatOf(localId: string): string {
  const { localSessionKey } = shareNow(localId);
  if (!localSessionKey) {
    throw new Error("the share has no chat");
  }
  return localSessionKey;
}

type Wake = { sessionKey: string; idempotencyKey: string; steerMode?: string; input: Record<string, unknown> };

function wakes(): Wake[] {
  return world.effects.turns as unknown as Wake[];
}

/** A wake's turn as its run reads it: its origin, and what the gate answers each tool. */
function turnOf(wake: Wake | undefined) {
  if (!wake) {
    throw new Error("no turn started");
  }
  const { input, sessionKey, idempotencyKey } = wake;
  const origin = readTurnOrigin({
    sessionKey,
    ...systemInputProvenance(input as never),
    inputSystemEntry: { type: input.type, text: input.text, idempotencyKey } as never,
  });
  const release = holdRunTurnOrigin(idempotencyKey, origin, sessionKey);
  const allowed = TOOLS.map(
    (toolName) => checkOutsideTurnToolCall({ toolName, agentId: SHARE_AGENT, runId: idempotencyKey } as never).allowed,
  );
  release();
  return { origin: origin.origin, allowed };
}

const HIS = { origin: "operator", allowed: [true, true, true] };

const recordKey = (localId: string) => `share_operator_join:${localId}`;

/** The operator's join as it is stored, and a hand that changes it. */
function joinRecord(localId: string): unknown {
  return getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(recordKey(localId));
}

function setJoinRecord(localId: string, value: string | Buffer | null): void {
  const database = getPlayerOneDb();
  expect(joinRecord(localId)).toBeDefined();
  database.prepare("DELETE FROM player_one_meta WHERE key = ?").run(recordKey(localId));
  if (value !== null) {
    database.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run(recordKey(localId), value);
  }
}

/** No turn for anyone's join but the operator's: the file waits on the card, with one bell. */
function expectOnlyACard(localId: string): void {
  expect(wakes()).toEqual([]);
  expect(world.effects.doors).toEqual([]);
  expect(card(localId)).toEqual(["lease.md"]);
  expect(world.effects.bells).toHaveLength(1);
}

describe.each([
  ["a new share chat with no turn yet", false],
  ["a chat whose last turn was the operator's", true],
] as const)("the turn after a join, in %s", (_name, inUse) => {
  const from = async () => (inUse ? await chatInUse() : undefined);

  it.each([
    ["pressed Join", OPERATOR],
    ["approved the request on a card", CARD],
  ])("is the operator's when the operator %s, with share and file tools", async (_who, authority) => {
    const localId = await ask(authority, await from());
    await ownerSends(localId);
    await filesLand(localId);
    expect(wakes()).toHaveLength(1);
    expect(turnOf(wakes()[0])).toEqual(HIS);
    expect(world.effects.bells).toEqual([]);
    // A turn of its own, in fixed words with nothing of the other side's.
    expect(wakes()[0]?.steerMode).toBe("defer");
    const input = JSON.stringify(wakes()[0]?.input);
    for (const theirs of ["Lease", "lease.md", "Felix", "Legal", shareId]) {
      expect(input).not.toContain(theirs);
    }
  });

  it.each([
    ["another page asked", OTHER_PAGE],
    ["an API key asked", API_KEY],
    ["someone else approved the request", OTHER_APPROVAL],
  ])("does not start when %s: the files wait on the card for Wake now", async (_who, authority) => {
    const localId = await ask(authority, await from());
    await ownerSends(localId);
    await filesLand(localId);
    expectOnlyACard(localId);

    await wakeShareChatNow({ authority: OPERATOR, sessionKey: chatOf(localId) });
    expect(wakes().map((wake) => wake.input.data)).toMatchObject([{ reason: "wake_now" }]);
    expect(turnOf(wakes()[0])).toEqual(HIS);
  });

  it("is held behind a running turn for the operator's join, and starts when that turn ends", async () => {
    const localId = await ask(OPERATOR, await from());
    await ownerSends(localId);
    world.runActive.value = true;
    await filesLand(localId);
    expect(wakes()).toEqual([]);
    world.runActive.value = false;
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expect(wakes().map(turnOf)).toEqual([HIS]);
  });

  it("is not held for anyone else's: the file is an ordinary arrival at once, and no turn follows", async () => {
    const localId = await ask(OTHER_PAGE, await from());
    await ownerSends(localId);
    world.runActive.value = true;
    // The minute's one input is used, so the note cannot join the running turn.
    await shareFilesDeps().reserveJoin(chatOf(localId), "another-member");
    await filesLand(localId);
    expectOnlyACard(localId);
    world.runActive.value = false;
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expectOnlyACard(localId);
  });
});

function cardsAreRaised(): void {
  configurePermissionRequests(
    createPermissionRequestHost({
      appendSystemEntry: async () => undefined,
      deliverSystemSessionInput: async () => undefined,
      log: { info: () => {}, warn: () => {} },
    }),
  );
}

/** What the operator typed on the dashboard to start the run, as the door records it; null when they did not. */
type Asking = { typed?: string | null };

/** The agent asks to join the next share by its link, in a turn of this chat. Answers the card's id. */
async function agentAsks(sessionKey: string, asking: Asking = {}): Promise<string> {
  shareId = shareUuid();
  rosterNumber = 0;
  const runId = `run-${shareId}`;
  const typed = asking.typed === undefined ? `Join ${LINK} and read it, please.` : asking.typed;
  const release = holdRunOperatorTypedText(runId, typed ?? undefined);
  try {
    return await raiseAsk(sessionKey, runId);
  } finally {
    release();
  }
}

async function raiseAsk(sessionKey: string, runId: string): Promise<string> {
  const origin = { origin: "operator" as const, passedOn: false };
  const tool = createShareTool({
    agentId: SHARE_AGENT,
    sessionKey,
    runId,
    operatorDeviceTurn: { sessionKey, agentId: SHARE_AGENT, runId, origin },
  });
  const result = await tool.execute("call-1", { action: "ask", link: LINK, reason: "To work on it together." });
  const answer = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  expect(answer).toMatchObject({ status: "waiting_for_operator" });
  const [card] = listPermissionRequests({ status: "pending" });
  if (!card) {
    throw new Error("no card");
  }
  return card.id;
}

/** The operator approves the card. Answers whether the join it makes is kept as the operator's. */
async function operatorApproves(id: string): Promise<boolean> {
  const answered = await resolvePermissionRequest({
    id,
    decision: "approve",
    resolvedBy: "operator",
    resolvedAsOperator: true,
  });
  expect(answered).toMatchObject({ ok: true });
  const row = getPlayerOneDb().prepare("SELECT local_id FROM shares WHERE share_id = ?").get(shareId);
  return joinRecord(String((row as { local_id: string }).local_id)) !== undefined;
}

describe("whose join an approved request is", () => {
  const OTHER_LINK = `https://other.example/__a2a__/join/${"S".repeat(43)}`;

  /** A chat that holds a share its operator joined, with that share's first files in. */
  async function chatWithShare(): Promise<{ sessionKey: string; localId: string }> {
    const localId = await ask(OPERATOR, await chatInUse());
    await ownerSends(localId);
    await filesLand(localId);
    return { sessionKey: chatOf(localId), localId };
  }

  beforeEach(cardsAreRaised);

  it.each([
    ["alone", LINK],
    ["among other words", `Look at this (${LINK}), then join.`],
    ["at the end of a sentence", `Please join ${LINK}.`],
  ])("the operator's, when the operator's message holds the link %s", async (_name, typed) => {
    expect(await operatorApproves(await agentAsks(await chatInUse(), { typed }))).toBe(true);
  });

  it("the operator's in a chat that holds a share, too, for a link the operator gave", async () => {
    const { sessionKey } = await chatWithShare();
    expect(await operatorApproves(await agentAsks(sessionKey))).toBe(true);
  });

  it.each<[string, Asking]>([
    ["no link", { typed: "Join the share we talked about." }],
    ["another link", { typed: `Join ${OTHER_LINK}, please.` }],
    ["a longer link that begins with this one", { typed: `Join ${LINK}abc` }],
  ])("not the operator's, when the operator's message holds %s", async (_name, asking) => {
    expect(await operatorApproves(await agentAsks(await chatInUse(), asking))).toBe(false);
  });

  it("not the operator's, when anything else started the turn", async () => {
    expect(await operatorApproves(await agentAsks(await chatInUse(), { typed: null }))).toBe(false);
  });

  it("not the operator's, for words a harness brought on the operator's behalf", async () => {
    shareId = shareUuid();
    const release = holdRunOperatorText("run-harness", `Join ${LINK}`);
    const id = await raiseAsk(await chatInUse(), "run-harness");
    release();
    expect(await operatorApproves(id)).toBe(false);
  });

  it("not the operator's, for the words of a scheduled job the operator wrote", async () => {
    shareId = shareUuid();
    const release = holdRunOperatorText("run-job", `Join ${LINK}`, RUN_OPERATOR_WORDS_WHERE.job("Morning"));
    const id = await raiseAsk(await chatInUse(), "run-job");
    release();
    expect(await operatorApproves(id)).toBe(false);
  });

  it("not the operator's, for a link a member left in the chat or that joined the operator's turn", async () => {
    const { sessionKey, localId } = await chatWithShare();
    world.runActive.value = true;
    await filesLand(localId);
    expect(readShareChatBudget(sessionKey).lastInjectionAt).not.toBeNull();
    // The turn's own message is still the operator's, and holds no link.
    const id = await agentAsks(sessionKey, { typed: "What did they send?" });
    expect(await operatorApproves(id)).toBe(false);
  });

  it("not the operator's in a Wake now turn or the turn after a join", async () => {
    const { sessionKey, localId } = await chatWithShare();
    await filesLand(localId);
    await wakeShareChatNow({ authority: OPERATOR, sessionKey });
    expect(wakes().map((wake) => wake.input.data)).toMatchObject([{ reason: "joined" }, { reason: "wake_now" }]);
    // Neither has a message the operator typed.
    expect(await operatorApproves(await agentAsks(sessionKey, { typed: null }))).toBe(false);
  });

  it("the operator's own press, whatever the chat holds", async () => {
    const { sessionKey } = await chatWithShare();
    shareId = shareUuid();
    expect(joinRecord(await ask(OPERATOR, sessionKey))).toBeDefined();
  });
});

describe("a turn that cannot start", () => {
  it.each([
    ["the chat is in Trash", () => void (world.paused.value = true)],
    [
      "the queue refuses it",
      () =>
        setShareFilesDepsForTests({
          ...shareFilesDeps(),
          deliverSystemTurn: async () => {
            throw new Error("the gateway is stopping");
          },
        }),
    ],
  ])("leaves the files on the card, with the bell, when %s", async (_name, fail) => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    fail();
    await filesLand(localId);
    expectOnlyACard(localId);
  });

  it("does so, too, when it was held behind a running turn", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    world.runActive.value = true;
    await shareFilesDeps().reserveJoin(chatOf(localId), "another-member");
    await filesLand(localId);
    world.runActive.value = false;
    world.paused.value = true;
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expectOnlyACard(localId);
  });
});

describe("a request to join, approved on its card", () => {
  // The approval reads the clock itself, which the files' arrival must agree with.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
  afterEach(() => void vi.useRealTimers());

  const PROMPTED = { shareId: shareUuid(), participantId: shareUuid(), name: "Counsel (Felix, Legal)" };

  it.each([
    ["by the operator starts the operator's turn", { resolvedAsOperator: true }, { operatorGaveLink: true }, [HIS]],
    ["by any other connection starts none", { resolvedAsOperator: false }, { operatorGaveLink: true }, []],
    [
      "by the operator, for a link the operator is not known to have given, starts none",
      { resolvedAsOperator: true },
      {},
      [],
    ],
    [
      "by the operator, when a share member's words prompted it, starts none",
      { resolvedAsOperator: true },
      { promptedBy: PROMPTED, operatorGaveLink: true },
      [],
    ],
  ] as const)("%s", async (_name, approval, raisedFrom, expected) => {
    cardsAreRaised();
    const sessionKey = await chatInUse();
    const raised = await raisePermissionRequest({
      requesterId: SHARE_AGENT,
      change: {
        kind: "share",
        action: "ask",
        linkKind: "files",
        linkHost: "owner.example",
        linkDigest: shareAskLinkDigest(LINK),
        agentId: SHARE_AGENT,
        agentName: SHARE_AGENT,
      },
      reason: "The operator pasted a link.",
      sessionKey,
      ...raisedFrom,
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    holdShareAskLink(raised.record.id, LINK);
    const resolved = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "someone",
      ...approval,
    });
    expect(resolved).toMatchObject({ ok: true });
    const asked = getPlayerOneDb().prepare("SELECT local_id FROM shares WHERE share_id = ?").get(shareId);
    const localId = String((asked as { local_id: string }).local_id);
    await ownerSends(localId);
    await filesLand(localId);
    expect(wakes().map(turnOf)).toEqual(expected);
    expect(world.effects.bells).toHaveLength(expected.length === 0 ? 1 : 0);
  });
});

describe("who may ask at all", () => {
  it.each([
    ["an agent on its own", { kind: "agent", agentId: SHARE_AGENT, sessionKey: "agent:x:main" }],
    ["a connection no person drives", connection("cli", ["operator.admin"])],
  ] as Array<[string, ShareAuthority]>)("%s joins nothing", async (_who, authority) => {
    await expect(ask(authority)).rejects.toThrow("authority_refused");
  });
});

describe("the operator's join is used once, and only a new ask of the operator's makes another", () => {
  it("survives a restart between the ask and the files", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    world.env.restart();
    resetSessionLastTurnsForTests();
    await filesLand(localId);
    expect(turnOf(wakes()[0])).toEqual(HIS);
  });

  it("is not brought back by files that land again, by a turn's end or by a restart", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    await filesLand(localId);
    await filesLand(localId);
    world.env.restart();
    await filesLand(localId);
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expect(wakes()).toHaveLength(1);
  });

  it("is not brought back by a second acceptance, even one that crosses the first", async () => {
    const localId = await ask(OPERATOR, await chatInUse());
    const asked = shareNow(localId);
    await ownerSends(localId);
    await filesLand(localId);
    // Taken in while the ask still read as waiting, so it arms the wake again.
    await receiveRosterOnMember({ share: asked, signed: ownerRoster(), now: T0 });
    await ownerSends(localId);
    await filesLand(localId);
    expect(wakes().map(turnOf)).toEqual([HIS]);
    expect(world.effects.bells).toHaveLength(1);
  });

  it("is not brought back when the owner removes this instance and takes it in again", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    await filesLand(localId);
    const land = await ownerOffers(localId);
    await ownerSends(localId, "active", false);
    expect(shareNow(localId).state).toBe("removed");
    await ownerSends(localId);
    await land();
    expect(wakes()).toHaveLength(1);
  });

  it("is made again when the operator joins again", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    await filesLand(localId);
    await leaveMemberShare(shareNow(localId), "operator", T0);
    expect(await ask(OPERATOR)).toBe(localId);
    await ownerSends(localId);
    await filesLand(localId);
    expect(wakes().map(turnOf)).toEqual([HIS, HIS]);
    // Two turns to the queue, not one delivered twice.
    expect(new Set(wakes().map((wake) => wake.idempotencyKey)).size).toBe(2);
  });

  it("goes to the latest ask: another page that asks after the operator does not inherit it", async () => {
    await ask(OPERATOR);
    const localId = await ask(OTHER_PAGE, await chatInUse());
    await ownerSends(localId);
    await filesLand(localId);
    expectOnlyACard(localId);
  });

  it.each([
    ["a day", OPERATOR_JOIN_TTL_MS, true],
    ["more than a day", OPERATOR_JOIN_TTL_MS + 1, false],
  ])("counts for files that arrive %s after the ask: %#", async (_name, later, counts) => {
    const localId = await ask(OPERATOR, await chatInUse());
    await ownerSends(localId);
    world.now.value = T0 + later;
    await filesLand(localId);
    if (counts) {
      expect(wakes().map(turnOf)).toEqual([HIS]);
    } else {
      expectOnlyACard(localId);
    }
  });

  it("does not outlast its day behind a running turn", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    world.runActive.value = true;
    await filesLand(localId);
    world.runActive.value = false;
    world.now.value = T0 + OPERATOR_JOIN_TTL_MS + 1;
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expect(wakes()).toEqual([]);
  });

  it.each([
    ["is missing, as for a share joined before it was kept", null],
    ["is empty", ""],
    ["has no time", "join-1"],
    ["is not text", Buffer.from("x")],
  ])("counts for nothing when it %s", async (_name, value) => {
    const localId = await ask(OPERATOR, await chatInUse());
    await ownerSends(localId);
    setJoinRecord(localId, value);
    await filesLand(localId);
    expectOnlyACard(localId);
  });

  it("counts for nothing when it goes while the wake is held: no turn starts, and the file still waits", async () => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    world.runActive.value = true;
    await shareFilesDeps().reserveJoin(chatOf(localId), "another-member");
    await filesLand(localId);
    setJoinRecord(localId, null);
    world.runActive.value = false;
    await finishShareJoinWakesOnTurnEnd(chatOf(localId));
    expect(wakes()).toEqual([]);
    expect(card(localId)).toEqual(["lease.md"]);
  });
});

describe("a share that is over before its files land starts no turn", () => {
  it("refused: the operator's join goes with the ask", async () => {
    const localId = await ask(OPERATOR);
    expect(joinRecord(localId)).toBeDefined();
    await receiveShareRefusal(shareNow(localId), shareNow(localId).requestId ?? "", T0);
    expect(shareNow(localId).state).toBe("refused");
    expect(joinRecord(localId)).toBeUndefined();
  });

  it.each([
    ["left", async (localId: string) => void (await leaveMemberShare(shareNow(localId), "operator", T0))],
    ["removed", async (localId: string) => void (await ownerSends(localId, "active", false))],
    ["ended", async (localId: string) => void (await ownerSends(localId, "ended"))],
    ["expired", async (localId: string) => void (await updateShare(localId, { state: "expired" }, T0))],
  ])("%s", async (state, over) => {
    const localId = await ask(OPERATOR);
    await ownerSends(localId);
    const land = await ownerOffers(localId);
    await over(localId);
    expect(shareNow(localId).state).toBe(state);
    expect(joinRecord(localId)).toBeUndefined();
    const told = world.effects.entries.length;
    await land();
    expect(wakes()).toEqual([]);
    // Nor does its chat hear of the file, or ring for it.
    expect(world.effects.entries).toHaveLength(told);
    expect(world.effects.bells).toEqual([]);
  });
});
