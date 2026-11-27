import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import type { ShareRequestChange } from "../../canon/permission-requests-share.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  type PermissionRequestRecord,
} from "../../permission-requests/registry.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "../sharing.test-helpers.js";
import { insertRosterRowInTransaction } from "../store-roster.js";
import { getShareByLocalId, insertShare } from "../store.js";
import { applyShareRequest } from "./share-request-apply.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-request-apply-");
});

afterEach(() => {
  resetPermissionRequestsForTests();
  env.dispose();
});

const ASKING_CHAT = "agent:general:dashboard:asking";
const OTHER_CHAT = "agent:general:dashboard:other";

function record(change: ShareRequestChange): PermissionRequestRecord {
  return {
    id: "decision-1",
    requesterId: "general",
    requesterName: "General",
    targetId: "general",
    targetName: "General",
    change,
    question: "General asks to change a share",
    asked: "change a share",
    sessionKey: ASKING_CHAT,
    status: "approved",
    createdAtMs: 1,
    expiresAtMs: 2,
  };
}

describe("an approved share card acts only on a share the asking chat owns (security code review, note 20)", () => {
  it.each([
    [
      "a rename",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "update",
        shareId,
        shareName: "a name the model chose",
        patch: { name: "renamed" },
      }),
    ],
    [
      "an added document",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "add",
        shareId,
        shareName: "a name the model chose",
        documents: [{ tabId: "t", workspaceId: "ws", path: "notes.md" }],
      }),
    ],
  ])("%s naming another chat's share is refused at apply and nothing changes", async (_label, changeFor) => {
    const other = ownerShareRow({ name: "Agreement", localSessionKey: OTHER_CHAT });
    await insertShare(other);
    const before = getShareByLocalId(other.localId);
    const change = changeFor(other.shareId);
    await expect(applyShareRequest(record(change), change)).rejects.toThrow(/not one this chat owns/);
    expect(getShareByLocalId(other.localId)).toEqual(before);
  });

  it("a rename of the asking chat's own share passes the binding", async () => {
    const own = ownerShareRow({ name: "Agreement", localSessionKey: ASKING_CHAT });
    await insertShare(own);
    const change: ShareRequestChange = {
      kind: "share",
      action: "update",
      shareId: own.shareId,
      shareName: "Agreement",
      patch: { showPresence: false },
    };
    await expect(applyShareRequest(record(change), change)).resolves.toBeUndefined();
    expect(getShareByLocalId(own.localId)?.showPresence).toBe(false);
  });
});

describe("a share card naming another chat's share is refused before it is shown (security code review, note 20)", () => {
  const appendSystemEntry = vi.fn(async () => undefined);

  beforeEach(() => {
    appendSystemEntry.mockClear();
    env.writeAgentsConfig([{ id: "general" }]);
    configurePermissionRequests(
      createPermissionRequestHost({
        appendSystemEntry,
        deliverSystemSessionInput: async () => undefined,
        log: { info: () => {}, warn: () => {} },
      }),
    );
  });

  it.each([
    [
      "update",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "update",
        shareId,
        shareName: "a name the model chose",
        patch: { name: "renamed" },
      }),
      /not one this chat owns/i,
    ],
    [
      "add",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "add",
        shareId,
        shareName: "a name the model chose",
        documents: [{ tabId: "t", workspaceId: "ws", path: "notes.md" }],
      }),
      /not one this chat owns/i,
    ],
    [
      "invite",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "invite",
        shareId,
        shareName: "a name the model chose",
        to: { shareId: shareUuid(), participantId: shareUuid(), name: "Jake" },
      }),
      /owner's chat/i,
    ],
    [
      "awake",
      (shareId: string): ShareRequestChange => ({
        kind: "share",
        action: "awake",
        shareId,
        shareName: "a name the model chose",
        sender: "anyone",
      }),
      /not live in this chat/i,
    ],
  ])("%s naming another chat's share is refused when raised and shows no card", async (_label, changeFor, pattern) => {
    const other = ownerShareRow({ name: "Agreement", localSessionKey: OTHER_CHAT });
    await insertShare(other);

    const raised = await raisePermissionRequest({
      requesterId: "general",
      change: changeFor(other.shareId),
      reason: "testing cross-chat refusal",
      sessionKey: ASKING_CHAT,
    });

    expect(raised.ok).toBe(false);
    if (!raised.ok) {
      expect(raised.reason).toMatch(pattern);
    }
    expect(listPermissionRequests()).toEqual([]);
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });

  it("invite naming another chat's share in to.shareId is refused before any card", async () => {
    const own = ownerShareRow({ name: "Agreement", localSessionKey: ASKING_CHAT });
    const other = ownerShareRow({ name: "Other", localSessionKey: OTHER_CHAT });
    const member = rosterRow({ keyId: "key_other_1234" });
    await insertShare(own);
    await insertShare(other);
    insertRosterRowInTransaction(getPlayerOneDb(), other.localId, member);

    const raised = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "invite",
        shareId: own.shareId,
        shareName: own.name,
        to: { shareId: other.shareId, participantId: member.participantId, name: "Jake" },
      },
      reason: "cross-chat invite target",
      sessionKey: ASKING_CHAT,
    });

    expect(raised.ok).toBe(false);
    expect(listPermissionRequests()).toEqual([]);
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });

  it("refuses a spoofed shareName, a joined share on owner-only actions, another chat's chat-kind share, unknown shares, and missing sessionKey", async () => {
    const own = ownerShareRow({ name: "Agreement", localSessionKey: ASKING_CHAT });
    const joined = memberShareRow({
      name: "Partner Docs",
      state: "active",
      localSessionKey: ASKING_CHAT,
    });
    const otherChatShare = ownerShareRow({
      kind: "chat",
      name: "Other Chat",
      localSessionKey: OTHER_CHAT,
    });
    const endedOwn = ownerShareRow({
      name: "Ended Share",
      state: "ended",
      localSessionKey: ASKING_CHAT,
    });
    await insertShare(own);
    await insertShare(joined);
    await insertShare(otherChatShare);
    await insertShare(endedOwn);

    const cases: Array<{ change: ShareRequestChange; sessionKey?: string; pattern: RegExp }> = [
      {
        change: {
          kind: "share",
          action: "update",
          shareId: own.shareId,
          shareName: "Spoofed Name",
          patch: { showPresence: false },
        },
        sessionKey: ASKING_CHAT,
        pattern: /does not match/i,
      },
      {
        change: {
          kind: "share",
          action: "add",
          shareId: joined.shareId,
          shareName: joined.name,
          documents: [{ tabId: "t", workspaceId: "ws", path: "notes.md" }],
        },
        sessionKey: ASKING_CHAT,
        pattern: /not one this chat owns/i,
      },
      {
        change: {
          kind: "share",
          action: "update",
          shareId: otherChatShare.shareId,
          shareName: otherChatShare.name,
          patch: { showPresence: false },
        },
        sessionKey: ASKING_CHAT,
        pattern: /not one this chat owns/i,
      },
      {
        change: {
          kind: "share",
          action: "awake",
          shareId: endedOwn.shareId,
          shareName: endedOwn.name,
          sender: "anyone",
        },
        sessionKey: ASKING_CHAT,
        pattern: /not live in this chat/i,
      },
      {
        change: {
          kind: "share",
          action: "awake",
          shareId: own.shareId,
          shareName: own.name,
          sender: { instanceKey: "key_stranger_1234", name: "Stranger" },
        },
        sessionKey: ASKING_CHAT,
        pattern: /member of this share/i,
      },
      {
        change: {
          kind: "share",
          action: "update",
          shareId: shareUuid(),
          shareName: "Ghost",
          patch: { showPresence: false },
        },
        sessionKey: ASKING_CHAT,
        pattern: /not found|no share/i,
      },
      {
        change: {
          kind: "share",
          action: "update",
          shareId: own.shareId,
          shareName: own.name,
          patch: { showPresence: false },
        },
        sessionKey: undefined,
        pattern: /no chat to act in/i,
      },
    ];

    for (const item of cases) {
      const raised = await raisePermissionRequest({
        requesterId: "general",
        change: item.change,
        reason: "hostile raise check",
        ...(item.sessionKey ? { sessionKey: item.sessionKey } : {}),
      });
      expect(raised.ok).toBe(false);
      if (!raised.ok) {
        expect(raised.reason).toMatch(item.pattern);
      }
    }
    expect(listPermissionRequests()).toEqual([]);
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });

  it("still raises valid own-chat, joined-chat awake, and owned agent-share cards unchanged", async () => {
    const own = ownerShareRow({ name: "Agreement", localSessionKey: ASKING_CHAT });
    const joined = memberShareRow({
      name: "Partner Docs",
      state: "active",
      localSessionKey: ASKING_CHAT,
    });
    const agentShare = ownerShareRow({
      kind: "agent",
      name: "Public Helper",
      localSessionKey: null,
    });
    const peer = rosterRow({ keyId: "key_peer_1234" });
    await insertShare(own);
    await insertShare(joined);
    await insertShare(agentShare);
    insertRosterRowInTransaction(getPlayerOneDb(), joined.localId, peer);

    const updateOwn = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "update",
        shareId: own.shareId,
        shareName: own.name,
        patch: { showPresence: false },
      },
      reason: "valid own update",
      sessionKey: ASKING_CHAT,
    });
    expect(updateOwn.ok).toBe(true);
    if (updateOwn.ok) {
      expect(updateOwn.record.question).toContain("Agreement");
    }

    const addOwn = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "add",
        shareId: own.shareId,
        shareName: own.name,
        documents: [{ tabId: "t", workspaceId: "ws", path: "notes.md" }],
      },
      reason: "valid own add",
      sessionKey: ASKING_CHAT,
    });
    expect(addOwn.ok).toBe(true);

    const inviteOwn = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "invite",
        shareId: own.shareId,
        shareName: own.name,
        to: { shareId: joined.shareId, participantId: peer.participantId, name: "Jake" },
      },
      reason: "valid own invite",
      sessionKey: ASKING_CHAT,
    });
    expect(inviteOwn.ok).toBe(true);

    const awakeJoined = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "awake",
        shareId: joined.shareId,
        shareName: joined.name,
        sender: { instanceKey: peer.keyId, name: "Jake" },
      },
      reason: "valid joined awake",
      sessionKey: ASKING_CHAT,
    });
    expect(awakeJoined.ok).toBe(true);

    const updateAgent = await raisePermissionRequest({
      requesterId: "general",
      change: {
        kind: "share",
        action: "update",
        shareId: agentShare.shareId,
        shareName: agentShare.name,
        patch: { agent: { visitorNotice: "Updated notice" } },
      },
      reason: "valid agent share update",
      sessionKey: ASKING_CHAT,
    });
    expect(updateAgent.ok).toBe(true);

    expect(listPermissionRequests({ status: "pending" })).toHaveLength(5);
    expect(appendSystemEntry).toHaveBeenCalledTimes(5);
  });
});
