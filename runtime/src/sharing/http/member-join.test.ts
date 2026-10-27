/**
 * A member's first roster through the real member route and the real chat
 * path (the second live journey, engram/inbox/2026-10-26-sharing-live-journey-2.md).
 *
 * F3: on host.example.com every roster push answered 500, because the member's share
 * chat was bound before its catalogue row existed ("chat catalogue row
 * disappeared before binding"), so no member could ever join. The tests that
 * should have caught it doubled `chat.js` or stubbed its target; nothing here
 * does: the store entry, the transcript, the catalogue row and the title are
 * the production writers over this test's state root and databases.
 *
 * F4: an asked member joined on an ended roster. A closing roster ends the ask
 * instead: one line in the chat the ask was made from, and no share chat, no
 * joined bell, no files hook, no faces.
 *
 * R5 (the Opus review of the live fixes): an asked member the owner removed
 * before reaching it waited thirty days on `asked` with nothing in its chat.
 * The owner's tell, an active roster that no longer names it, carrying its
 * welcome, ends the ask with one `removed` line; the same roster without the
 * welcome is refused, as any roster to an ask is.
 *
 * Doubled: the operator bell registry (a spy, as the route's other tests do),
 * the face fetch (a spy: it would call the owner's address) and the files
 * hooks (core's seam, a spy).
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2aTestKeys } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { askOperator } from "../../channels/operator/registry.js";
import { getChat, listChats, recordExternalUserActivity } from "../../chat-catalog/store.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resolveSessionGenerationIdentity } from "../../gateway/session-generation-identity.js";
import { ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import { resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.lookup.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { fetchShareMemberFace } from "../faces.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "../files-hooks.js";
import { buildRosterBody, signRoster } from "../roster.js";
import { memberShareRow, shareUuid } from "../sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "../store.js";
import { startShareRouteHarness, type ShareRouteHarness } from "./share-route.test-helpers.js";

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

const AGENT = "share-joiner";
const SHARE_NAME = "Shareholders' Agreement";
const OWNER_PID = shareUuid();
const SELF_PID = shareUuid();

let harness: ShareRouteHarness;
let owner: A2aTestKeys;
let askingChat: string;
const onShareJoined = vi.fn(async () => {});

beforeEach(async () => {
  harness = await startShareRouteHarness();
  setSessionsDbPathForTests(path.join(harness.env.directory, "sessions.db"));
  harness.env.writeAgentsConfig([{ id: "main", default: true }, { id: AGENT }]);
  clearConfigCache();
  await workspaceCreate({
    name: "joiner workspace",
    localPath: path.join(harness.env.directory, "workspaces", AGENT),
    agentId: AGENT,
    projectLinkMode: "owner-managed",
  });
  owner = harness.newKeys();
  // The chat the person asked from, made the ordinary way so a notice can land in it.
  askingChat = `agent:${AGENT}:dashboard:${shareUuid()}`;
  await recordExternalUserActivity({ sessionKey: askingChat, agentId: AGENT });
  await ensureSessionInputTarget({ sessionKey: askingChat });
  vi.mocked(askOperator).mockClear();
  vi.mocked(fetchShareMemberFace).mockClear();
  onShareJoined.mockClear();
  setShareFilesHooks({ onShareJoined });
});

afterEach(async () => {
  resetShareFilesHooksForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  await harness.dispose();
  clearConfigCache();
});

function selfKeys(): { keyId: string; publicKey: string } {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no instance identity");
  }
  return { keyId: identity.identity.keyId, publicKey: identity.identity.publicKey };
}

function member(keys: { keyId: string; publicKey: string }, participantId: string, isOwner: boolean) {
  return {
    participantId,
    keyId: keys.keyId,
    publicKey: keys.publicKey,
    address: isOwner ? "https://owner.example" : "https://member.example",
    profile: { displayName: isOwner ? "Felix" : "Jake", installation: isOwner ? "mai" : "Legal" },
    agent: { name: "Assistant" },
    joinedAt: 1,
    isOwner,
  };
}

/** An asked share; `askedFrom` null is an ask from the Sharing page, which comes from no chat. */
async function askedShare(askedFrom: string | null = askingChat) {
  const row = memberShareRow({
    ownerKeyId: owner.keyId,
    ownerPublicKey: owner.publicKey,
    agentId: AGENT,
    askedFromSessionKey: askedFrom,
  });
  await insertShare(row);
  return row;
}

/**
 * The owner's push of roster `number`, signed and welcomed as the owner's
 * sender sends it; `namesSelf: false` is the roster that removed this
 * instance, and `welcome: false` the same body with no welcome.
 */
async function pushRoster(
  row: Awaited<ReturnType<typeof askedShare>>,
  number: number,
  state: "active" | "ended" | "expired",
  options: { namesSelf?: boolean; welcome?: boolean } = {},
) {
  const members = [member(owner, OWNER_PID, true)];
  if (options.namesSelf !== false) {
    members.push(member(selfKeys(), SELF_PID, false));
  }
  const signed = signRoster(
    buildRosterBody({
      shareId: row.shareId,
      number,
      state,
      name: SHARE_NAME,
      issuedAt: 1,
      expiresAt: null,
      ownerParticipantId: OWNER_PID,
      ownerKeyId: owner.keyId,
      members,
      documents: [{ filename: "agreement.md", state: "on" }],
    }),
    owner.privateKeyPem,
  );
  return await harness.post({
    path: `/__a2a__/shares/${row.shareId}/roster`,
    body: JSON.stringify({
      v: 1,
      kind: "roster",
      roster: signed,
      ...(options.welcome === false ? {} : { welcome: { requestId: row.requestId } }),
    }),
    signer: owner,
  });
}

function storePathOf(sessionKey: string): string {
  return resolveGatewaySessionStoreTarget({ cfg: loadConfig(), key: sessionKey, scanLegacyKeys: false }).storePath;
}

/** The share notices written into a chat's transcript, read from the file the production writer appended to. */
async function shareNoticesIn(sessionKey: string): Promise<string[]> {
  const storePath = storePathOf(sessionKey);
  const sessionId = SessionStore.get(storePath, sessionKey)?.sessionId ?? "";
  const file = resolveSessionGenerationIdentity({ sessionKey, sessionId, agentId: AGENT, storePath }).transcriptPath;
  // The append is passive and in the chat's lane; wait for it rather than for a fixed time.
  await vi.waitFor(() => expect(fs.readFileSync(file, "utf8")).toContain("share-notice"), { timeout: 5_000 });
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes('"share-notice"'));
}

function chatsOfAgent(): string[] {
  return listChats({})
    .filter((chat) => chat.agentId === AGENT)
    .map((chat) => chat.sessionKey)
    .toSorted();
}

describe("a member's first roster creates its share chat through the real chat path (the second live journey, F3)", () => {
  it("asked from no chat, answers 200 and the share is active in a new chat of the agent, catalogued and titled with the share's name", async () => {
    const row = await askedShare(null);
    const reply = await pushRoster(row, 1, "active");
    expect(reply.status, reply.body).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ ok: true, accepted: 1 });

    const share = getShareByLocalId(row.localId);
    expect(share).toMatchObject({ state: "active", rosterNumber: 1, name: SHARE_NAME, selfParticipantId: SELF_PID });
    const sessionKey = share?.localSessionKey ?? "";
    expect(sessionKey).toMatch(new RegExp(`^agent:${AGENT}:dashboard:[0-9a-f-]{36}$`));
    expect(sessionKey).not.toBe(askingChat);

    // The store entry and the catalogue row name the same generation, and both carry the title.
    const entry = SessionStore.get(storePathOf(sessionKey), sessionKey);
    expect(entry?.sessionId).toBeTruthy();
    const catalogued = getChat(sessionKey);
    expect(catalogued).toMatchObject({ sessionId: entry?.sessionId, agentId: AGENT, title: SHARE_NAME });

    // The joined line lands in the new chat.
    expect((await shareNoticesIn(sessionKey)).filter((line) => line.includes("Joined a share"))).toHaveLength(1);
    expect(vi.mocked(askOperator)).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: `share-joined:${row.shareId}` }),
    );
    expect(onShareJoined).toHaveBeenCalledWith({ shareLocalId: row.localId, sessionKey });
  });
});

describe("a member's share joins the chat it was asked from (operator, 2026-10-27)", () => {
  it("binds to the asking chat when it is a live chat of the share's agent, keeps its title, and makes no new chat", async () => {
    const before = chatsOfAgent();
    const row = await askedShare();
    const reply = await pushRoster(row, 1, "active");
    expect(reply.status, reply.body).toBe(200);

    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "active", localSessionKey: askingChat });
    expect(chatsOfAgent()).toEqual(before);
    expect(getChat(askingChat)?.title ?? null).not.toBe(SHARE_NAME);
    expect((await shareNoticesIn(askingChat)).filter((line) => line.includes("Joined a share"))).toHaveLength(1);
    expect(onShareJoined).toHaveBeenCalledWith({ shareLocalId: row.localId, sessionKey: askingChat });
  });
});

describe("an asked member never joins on a closing roster (the second live journey, F4)", () => {
  it.each([["ended"], ["expired"]] as const)(
    "a roster whose state is %s ends the ask with one line in the asking chat, and makes no share chat, bell, hook or faces",
    async (state) => {
      const row = await askedShare();
      const before = chatsOfAgent();
      const reply = await pushRoster(row, 4, state);
      expect(reply.status, reply.body).toBe(200);
      expect(JSON.parse(reply.body)).toMatchObject({ ok: true, accepted: 4 });

      const share = getShareByLocalId(row.localId);
      expect(share).toMatchObject({ state, rosterNumber: 4, localSessionKey: null });
      expect(share?.endedAt).toEqual(expect.any(Number));
      const notices = await shareNoticesIn(askingChat);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(state === "ended" ? "The share ended" : "The share expired");

      expect(chatsOfAgent()).toEqual(before);
      expect(vi.mocked(askOperator)).not.toHaveBeenCalled();
      expect(onShareJoined).not.toHaveBeenCalled();
      expect(vi.mocked(fetchShareMemberFace)).not.toHaveBeenCalled();

      // The owner's next push of it is answered closed, so the owner stops owing it (S2), and changes nothing.
      const again = await pushRoster(row, 4, state);
      expect(again.status).toBe(403);
      expect(JSON.parse(again.body)).toEqual({ error: state === "ended" ? "share_ended" : "share_expired" });
      expect(getShareByLocalId(row.localId)).toMatchObject({ state, rosterNumber: 4, localSessionKey: null });
      expect(chatsOfAgent()).toEqual(before);
    },
  );
});

describe("an asked member the owner removed before reaching it ends its ask (the Opus review of the live fixes, R5)", () => {
  it("the owner's welcomed roster that no longer names it ends the ask as removed, with one line in the asking chat and no share chat, bell, hook or faces", async () => {
    const row = await askedShare();
    const before = chatsOfAgent();

    // Without its welcome, nobody's roster moves an ask: refused as from a stranger, nothing changes.
    const unwelcomed = await pushRoster(row, 3, "active", { namesSelf: false, welcome: false });
    expect(unwelcomed.status).toBe(401);
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "asked", rosterNumber: 0 });

    const reply = await pushRoster(row, 3, "active", { namesSelf: false });
    expect(reply.status, reply.body).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ ok: true, accepted: 3 });
    const share = getShareByLocalId(row.localId);
    expect(share).toMatchObject({ state: "removed", rosterNumber: 3, name: SHARE_NAME, localSessionKey: null });
    expect(share?.endedAt).toEqual(expect.any(Number));
    const notices = await shareNoticesIn(askingChat);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("This instance was removed from the share");

    expect(chatsOfAgent()).toEqual(before);
    expect(vi.mocked(askOperator)).not.toHaveBeenCalled();
    expect(onShareJoined).not.toHaveBeenCalled();
    expect(vi.mocked(fetchShareMemberFace)).not.toHaveBeenCalled();

    // A removed row answers the owner as a stranger, as one removed after joining does.
    const again = await pushRoster(row, 4, "active");
    expect(again.status).toBe(401);
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "removed", rosterNumber: 3 });
  });
});
