/**
 * Deleting an agent and the shares that name it (lanes/fold.md F13), over the
 * real stores: the step `delete.ts` runs as 6b, driven directly, because the
 * whole teardown writes a config lease, trashes directories and deprovisions
 * a sandbox user (`a2a/open/review-fixes.test.ts` pins that the step is wired).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JAILED_AGENT,
  ROOM_PERSON,
  ROOM_TEST_ORIGIN,
  startRoomTestHarness,
  type RoomTestHarness,
} from "../../a2a/invites/room.test-helpers.js";
import { createChatShare } from "../../a2a/invites/share-arm.js";
import { closeSharesForDeletedAgent, describeDeletedAgentShares } from "../../a2a/open/agent-deleted.js";
import { createAgentShare } from "../../a2a/open/share-arm.js";
import { getA2aOpenPublication } from "../../a2a/open/store.js";
import { getA2aGrant } from "../../a2a/store/grants.js";
import { ownerShareRow } from "../../sharing/sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "../../sharing/store.js";

let room: RoomTestHarness;

beforeEach(async () => {
  room = await startRoomTestHarness("agent-delete-shares-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ROOM_TEST_ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  room.dispose();
});

describe("deleting an agent", () => {
  it("deleting an agent ends its public link and the chat invites of its chats and hands its other shares to core's entry point once", async () => {
    // The jailed agent has all three: a public link, an invite into one of its
    // hosted chats, and a files share it owns.
    const publicationId = await room.publishOther(JAILED_AGENT);
    const opened = await createAgentShare(ROOM_PERSON, { publicationId });
    if (!opened.ok) {
      throw new Error(opened.code);
    }
    const grantId = getA2aOpenPublication(publicationId)?.grantId;
    const chat = await room.hostedChat(await room.connect({ publicationId }), JAILED_AGENT);
    const invite = await createChatShare(ROOM_PERSON, { sessionKey: chat });
    if (!invite.ok) {
      throw new Error(invite.code);
    }
    const files = ownerShareRow({ agentId: JAILED_AGENT, localSessionKey: `agent:${JAILED_AGENT}:main` });
    await insertShare(files);
    // Another agent's invite is not this deletion's business.
    const other = await createChatShare(ROOM_PERSON, { sessionKey: room.sessionKey });
    if (!other.ok) {
      throw new Error(other.code);
    }

    const closed = await closeSharesForDeletedAgent(JAILED_AGENT);

    expect(closed).toEqual({ publicLinks: [publicationId], chatInvites: 1, otherShares: 1 });
    expect(describeDeletedAgentShares(closed)).toBe(
      "1 public link(s) closed, 1 chat invite(s) withdrawn, 1 other share(s) ended or left",
    );
    // The link is gone with its share row and its grant; the invite's row stays, ended.
    expect(getA2aOpenPublication(publicationId)).toBeNull();
    expect(getShareByLocalId(opened.share.localId)).toBeNull();
    expect(grantId ? getA2aGrant(grantId)?.state : "revoked").toBe("revoked");
    expect(getShareByLocalId(invite.share.localId)?.state).toBe("ended");
    expect(getShareByLocalId(files.localId)?.state).toBe("ended");
    expect(getShareByLocalId(other.share.localId)?.state).toBe("active");

    // A second run finds nothing: each share was ended once.
    expect(await closeSharesForDeletedAgent(JAILED_AGENT)).toEqual({ publicLinks: [], chatInvites: 0, otherShares: 0 });
  });

  it("says so when no share named the agent", async () => {
    const closed = await closeSharesForDeletedAgent("nobody");
    expect(describeDeletedAgentShares(closed)).toBe("no share named this agent");
  });
});
