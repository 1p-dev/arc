/**
 * Joining a hosted chat, between two real instances: the invite made as a share
 * of kind `chat` on the host's person connection (`shares.create`), the join
 * made with `shares.join` on the importer's, the token crossing in the Player
 * One envelope over the real signed transport, and the host placing the new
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
  CHAT_JOINER_TEST_MODE_ENV,
  chatInviteUses,
  endChatInvite,
  joinChat,
  joinChatLink,
  makeChatInvite,
} from "./chat-invite-shares.js";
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

beforeAll(async () => {
  paired = await startPairedConversation({
    timeoutMs: SUITE_TIMEOUT_MS,
    names: ["room-host", "room-joiner"],
    requesterEnv: CHAT_JOINER_TEST_MODE_ENV,
  });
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
      const made = await makeChatInvite(paired.owner, { sessionKey: paired.hostedChatKey });
      expect(made.link).toContain("/__a2a__/join/");
      expect(new URL(made.link).searchParams.get("agent")).toBeTruthy();

      // A link naming anywhere else is refused on the joining side, before anything leaves.
      const elsewhere = made.link.replace(/^https?:\/\/[^/]+/, "https://nowhere.example");
      expect(await joinChatLink(paired.requester, elsewhere)).toEqual({ ok: false, code: "join_no_grant" });

      const joined = await joinChat(paired.requester, made.link);
      expect(joined.importedAgentId).toBe(paired.paired.importedAgentId);
      expect(joined.sessionKey).not.toBe(paired.directChatKey);

      // No hosted chat of its own: the host still has the one room, and it says who joined.
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
      await eventually("joined line", async () => (await hostedChatText(paired)).includes(" joined"));
      expect(await chatInviteUses(paired.owner, made.shareId)).toBe(1);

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
      await endChatInvite(paired.owner, made.shareId);
      expect(await joinChatLink(paired.requester, made.link)).toEqual({ ok: false, code: "join_revoked" });
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
    },
    CASE_TIMEOUT_MS,
  );
});
