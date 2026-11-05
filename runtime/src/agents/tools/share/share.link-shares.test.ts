/**
 * `rotate` and `end` of a share with no files, named by id (private-repo/1p/shared-
 * documents D29, Q21): a chat invite of this chat (fold's chat kind) and a
 * public link (the agent kind), which has no chat at all. The tool resolves the
 * id and acts with the agent's authority; whether that agent may is the
 * service's narrowing check, never the tool's. Over the real stores and fold's
 * real arms.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROOM_AGENT,
  ROOM_PERSON,
  ROOM_TEST_ORIGIN,
  startRoomTestHarness,
  type RoomTestHarness,
} from "../../../a2a/invites/room.test-helpers.js";
import { createChatShare } from "../../../a2a/invites/share-arm.js";
import { OPEN_TEST_ORIGIN, startOpenTestHarness, type OpenTestHarness } from "../../../a2a/open/open.test-helpers.js";
import { createAgentShare } from "../../../a2a/open/share-arm.js";
import { getShareByLocalId } from "../../../sharing/store.js";
import { createShareTool } from "./index.js";

async function run(agentId: string, sessionKey: string, args: Record<string, unknown>) {
  const result = await createShareTool({ agentId, sessionKey }).execute("call-1", args);
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("a chat invite, from the chat it is for", () => {
  let room: RoomTestHarness;

  beforeEach(async () => {
    room = await startRoomTestHarness("share-tool-invite-");
    vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ROOM_TEST_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    room.dispose();
  });

  async function invite() {
    const made = await createChatShare(ROOM_PERSON, { sessionKey: room.sessionKey });
    if (!made.ok) {
      throw new Error(`invite refused: ${made.code}`);
    }
    return made.share;
  }

  it("list shows this chat's invites by id, never by link", async () => {
    const share = await invite();
    const listed = await run(ROOM_AGENT, room.sessionKey, { action: "list" });
    expect(listed).toMatchObject({ status: "done", invites: [{ shareId: share.shareId, kind: "chat" }] });
    expect(JSON.stringify(listed)).not.toContain("/__a2a__/join/");
  });

  it("rotate and end take this chat's invite by its id and act at once, with no link in the answer", async () => {
    const share = await invite();
    const rotated = await run(ROOM_AGENT, room.sessionKey, { action: "rotate", share: share.shareId });
    expect(rotated).toMatchObject({ status: "done", rotated: share.shareId });
    expect(JSON.stringify(rotated)).not.toContain("/__a2a__/join/");
    expect(getShareByLocalId(share.localId)?.linkGeneration).toBe(share.linkGeneration + 1);
    expect(await run(ROOM_AGENT, room.sessionKey, { action: "end", share: share.shareId })).toMatchObject({
      status: "done",
      ended: share.shareId,
    });
    expect(getShareByLocalId(share.localId)?.state).toBe("ended");
  });

  it("another chat's agent is told there is no such share, and the invite is unchanged", async () => {
    const share = await invite();
    const elsewhere = `agent:${ROOM_AGENT}:dashboard:elsewhere`;
    for (const action of ["rotate", "end"]) {
      expect(await run(ROOM_AGENT, elsewhere, { action, share: share.shareId })).toMatchObject({
        error: "share_not_found",
      });
    }
    expect(getShareByLocalId(share.localId)).toMatchObject({ state: "active", linkGeneration: share.linkGeneration });
  });
});

describe("a public link, which has no chat", () => {
  let harness: OpenTestHarness;

  beforeEach(async () => {
    harness = await startOpenTestHarness({
      prefix: "share-tool-public-link-",
      extraAgents: [{ id: "main" }, { id: "general" }],
    });
    vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", OPEN_TEST_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    harness.dispose();
  });

  async function opened() {
    const made = await createAgentShare(ROOM_PERSON, { publicationId: harness.publicationId });
    if (!made.ok) {
      throw new Error(`open refused: ${made.code}`);
    }
    return made.share;
  }

  it("an agent that is neither main nor the published one is refused by the service's narrowing check, and the link is unchanged", async () => {
    const share = await opened();
    for (const action of ["rotate", "end"]) {
      const refused = await run("general", "agent:general:dashboard:any", { action, share: share.shareId });
      expect(refused).toMatchObject({ error: "share_refused", code: "authority_refused" });
    }
    expect(getShareByLocalId(share.localId)).toMatchObject({ state: "active" });
  });

  it("the main agent, which holds the share tool the sandboxed published agent does not, rotates and ends it", async () => {
    const share = await opened();
    const main = "agent:main:dashboard:any";
    expect(await run("main", main, { action: "rotate", share: share.shareId })).toMatchObject({
      status: "done",
      rotated: share.shareId,
    });
    expect(await run("main", main, { action: "end", share: share.shareId })).toMatchObject({
      status: "done",
      ended: share.shareId,
    });
    expect(getShareByLocalId(share.localId)).toBeNull();
  });

  it("its own agent rotates it, every conversation it carried ending, then ends it", async () => {
    const share = await opened();
    const own = `agent:${harness.agentId}:dashboard:any`;
    const rotated = await run(harness.agentId, own, { action: "rotate", share: share.shareId });
    expect(rotated).toMatchObject({ status: "done", rotated: share.shareId, endedConversations: 0 });
    expect(JSON.stringify(rotated)).not.toContain("/__a2a__/open/");
    expect(await run(harness.agentId, own, { action: "end", share: share.shareId })).toMatchObject({
      status: "done",
      ended: share.shareId,
    });
    // Fold's end deletes a public link's share row with its link (F6).
    expect(getShareByLocalId(share.localId)).toBeNull();
  });
});
