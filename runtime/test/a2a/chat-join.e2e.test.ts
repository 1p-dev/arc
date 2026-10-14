/**
 * Joining a hosted chat, between two real instances: the invite made by the
 * host's RPC, the join made by the importer's, the token crossing in the Player One
 * envelope over the real signed transport, and the host placing the new
 * conversation in the invited chat.
 *
 * TWO INSTANCES, SO THE JOINER IS THE SAME INSTALLATION. The importer that
 * started the room joins it again from a NEW chat, over its own grant: a second
 * conversation from the same place. That exercises every hop a join takes (the
 * link, the token on the wire, the route, the mapping, the joined line, a
 * message from the joined chat landing in the room) without a third boot; the
 * three-party journey is the next lane's.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  hostedChatKeys,
  hostedChatText,
  startPairedConversation,
  type PairedConversation,
} from "./paired-conversation.js";

/** Two full boots, the pairing, the opening message, a join and one message. */
const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

async function eventually(label: string, check: () => Promise<boolean>, deadlineMs = 3 * 60 * 1000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (await check().catch(() => false)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`chat join step "${label}" did not happen within ${deadlineMs}ms`);
}

async function refusalOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "(answered)";
}

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS, names: ["room-host", "room-joiner"] });
}, SUITE_TIMEOUT_MS);

let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  await paired?.stop({ keepHome: anyCaseFailed });
});

describe("a connection joins a chat another installation hosts", () => {
  it(
    "lands the new conversation in the invited chat, says who joined, and carries its words there",
    async () => {
      const made = await paired.owner.rpc<{ url: string; invite: { inviteId: string } }>("a2a.chat.invite.create", {
        sessionKey: paired.hostedChatKey,
      });
      expect(made.url).toContain("/__a2a__/join/");

      // A link naming anywhere else is refused on the joining side, before anything leaves.
      const elsewhere = made.url.replace(/^https?:\/\/[^/]+/, "https://nowhere.example");
      expect(await refusalOf(paired.requester.rpc("a2a.chat.join", { link: elsewhere }))).toContain("join_no_grant");

      const joined = await paired.requester.rpc<{ sessionKey: string; importedAgentId: string }>("a2a.chat.join", {
        link: made.url,
      });
      expect(joined.importedAgentId).toBe(paired.paired.importedAgentId);
      expect(joined.sessionKey).not.toBe(paired.directChatKey);

      // No hosted chat of its own: the host still has the one room, and it says who joined.
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
      await eventually("joined line", async () => (await hostedChatText(paired)).includes(" joined"));
      const listed = await paired.owner.rpc<{ invites: Array<{ inviteId: string; uses: number }> }>(
        "a2a.chat.invite.list",
        { sessionKey: paired.hostedChatKey },
      );
      expect(listed.invites.find((row) => row.inviteId === made.invite.inviteId)?.uses).toBe(1);

      // What the joined chat says reaches the ROOM, not a chat of its own.
      const word = `joined-ask-${randomUUID().slice(0, 8)}`;
      const ack = await paired.requester.rpc<{ status?: string }>("chat.send", {
        sessionKey: joined.sessionKey,
        message: `from the joined chat ${word}`,
        idempotencyKey: `join-ask-${word}`,
      });
      expect(ack.status).toBe("started");
      await eventually("word in the room", async () => (await hostedChatText(paired)).includes(word));
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);

      // Revoked, the same link is refused by the host with its reason, and nothing more is made.
      await paired.owner.rpc("a2a.chat.invite.revoke", { inviteId: made.invite.inviteId });
      expect(await refusalOf(paired.requester.rpc("a2a.chat.join", { link: made.url }))).toContain("join_revoked");
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
    },
    CASE_TIMEOUT_MS,
  );
});
