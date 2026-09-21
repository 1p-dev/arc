/**
 * A conversation survives a restart of either instance, and ends when a person
 * ends it.
 *
 * Author: lane `{02p}` (section 02 chunk B). The round trip itself is
 * `conversation-round-trip.e2e.test.ts`; this file is the two things that can
 * only be shown by breaking something -- taking an instance away and bringing
 * it back, and revoking a grant mid-conversation.
 *
 * NO RECORDING PROXY HERE. Nothing in this file asserts on the bytes, and a
 * second process in the path of every signed request is a cost with no return;
 * `capture: false` is also the control that tells a pairing failure inside the
 * proxy from one behind it.
 *
 * THE RESTART CASE IS ABOUT IDENTITY, NOT UPTIME. Anyone can send a second
 * message after a restart; the claim is that it lands in the SAME two chats,
 * which is `docs/conversations.md`'s requirement that restarting an instance
 * does not create a new chat. So the keys are captured before the restart and
 * compared after it, and the reply has to arrive in the original chat.
 *
 * AN EXCHANGE HERE IS A SEND. A shared chat is a team chat (operator,
 * 2026-09-21): the host's agent reaches the other side only by a `teammate` send
 * to the hosted chat's own key, and its prose stays with its operator. Every
 * exchange is `exchangeBySend`'s, and the importer-restart case is where this
 * file shows the prose stayed: by then the conversation has been through a
 * restart of each side, and the importer's boot sweep has pulled it.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { waitForProvisionedAgent } from "./easy-instance.js";
import { waitForResponsiveInstance } from "./harness-provider.js";
import {
  exchangeBySend,
  hostedChatKeys,
  hostedChatText,
  importerSideText,
  scriptHostReply,
  startPairedConversation,
  type PairedConversation,
  type SentExchange,
} from "./paired-conversation.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";

const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

/** Every exchange this file completed, in order, so a later case can speak about all of them. */
const exchanges: SentExchange[] = [];

async function exchange(label: string): Promise<SentExchange> {
  const done = await exchangeBySend(paired, { label });
  exchanges.push(done);
  return done;
}

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS, names: ["host", "importer"], capture: false });
}, SUITE_TIMEOUT_MS);

// A failing scenario keeps both temp homes so the cause can be read out of the
// receiving instance's gateway log. Nothing else says WHY a message was
// refused: the delivery queue records only that it gave up.
let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  await paired?.stop({ keepHome: anyCaseFailed });
});

describe("a conversation outlives a restart and ends with a revocation", () => {
  it(
    "keeps the same two chats when the hosting instance restarts",
    async () => {
      const before = await exchange("before-restart");

      await paired.owner.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(paired.owner, { agentId: PROVISIONED_AGENT_ID });
      await waitForResponsiveInstance(paired.owner);
      // The session store does not survive a restart on a MINIMAL instance;
      // these are full boots with a real `sessions.db`, which is why the model
      // set on the hosted chat is still there to answer with.
      const after = await exchange("after-restart");

      // THE SAME TWO CHATS. Both asks are in the one hosted chat, both sends are
      // in the one chat they were asked from, and no second chat was opened.
      const theirs = await hostedChatText(paired);
      expect(theirs).toContain(before.ask);
      expect(theirs).toContain(after.ask);
      const mine = await importerSideText(paired);
      expect(mine).toContain(before.sent);
      expect(mine).toContain(after.sent);
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "keeps the same two chats when the importing instance restarts",
    async () => {
      await paired.requester.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(paired.requester, { agentId: PROVISIONED_AGENT_ID });
      await waitForResponsiveInstance(paired.requester);

      const after = await exchange("after-importer-restart");
      const mine = await importerSideText(paired);
      expect(mine).toContain(after.sent);
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);

      // THE NEGATIVE CONTROL: PROSE DOES NOT CROSS, NOT EVEN ACROSS A RESTART.
      // Every exchange so far ended with a line of prose from the host's agent.
      // Each is in the host's own chat, so the absences are about words that
      // exist, and none is on the importer: not in its chat, which is durable
      // and which its boot sweep has just pulled into, and not in what its own
      // models have been handed since it came back (the captures are in the
      // process, so a restart empties them).
      const theirs = await hostedChatText(paired);
      expect(exchanges.length, "the control: there are exchanges to speak about").toBeGreaterThan(0);
      for (const done of exchanges) {
        expect(theirs, "the host's closing prose is not in its own chat").toContain(done.closing);
        expect(mine, "the host's prose reached the importer").not.toContain(done.closing);
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "tells the requester the truth on the exchange after a revocation",
    async () => {
      await paired.owner.rpc("a2a.grant.revoke", { grantId: paired.paired.grantId });

      const afterRevoke = `after-revoke-${randomUUID().slice(0, 8)}`;
      // THE HOST IS SCRIPTED TO SEND, so "no answer" below is about a refusal.
      // Left to itself the host's agent answers in prose, which crosses nothing,
      // and an exchange admitted by mistake would then look exactly like one
      // that was refused. A send crosses, so an admitted exchange is answered.
      const neverSent = `never-sent-${randomUUID().slice(0, 8)}`;
      await scriptHostReply(paired, { text: `The word is ${neverSent}` });
      const ack = await paired.requester.rpc<{ status?: string }>("chat.send", {
        sessionKey: paired.directChatKey,
        message: `please look this up: ${afterRevoke}`,
        idempotencyKey: `revoked-${afterRevoke}`,
      });
      // The send still STARTS: this instance's own grant row is untouched by a
      // revocation on the other side, and nothing in section 01 tells it. The
      // truth arrives from the exchange, which is the whole point.
      expect(ack.status).toBe("started");

      const until = Date.now() + 4 * 60 * 1000;
      let messages: Array<{ role?: string }> = [];
      while (Date.now() < until) {
        const page = await paired.requester
          .rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
            sessionKey: paired.directChatKey,
            limit: 100,
          })
          .catch(() => ({ messages: [] as Array<{ role?: string }> }));
        messages = page.messages ?? [];
        if (JSON.stringify(messages).includes("did not reach the other instance")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
      // A refusal the person can see, in the chat they are looking at, rather
      // than a message that vanished. And the agent was NOT woken to explain
      // it: `a2a-delivery-failed` is a passive entry.
      expect(
        JSON.stringify(messages),
        "no delivery failure reached the chat after the grant was revoked",
      ).toContain("did not reach the other instance");
      // And no answer arrived, because the exchange was refused: not the send
      // the host was scripted to make, and nothing else that names the ask.
      // Counted on the rows rather than searched for in a serialised blob: the
      // ask's nonce is in the operator's OWN row either way, so only the role
      // tells them apart.
      const answers = messages.filter(
        (row) =>
          row.role === "assistant" &&
          (JSON.stringify(row).includes(neverSent) || JSON.stringify(row).includes(afterRevoke)),
      );
      expect(answers, "the revoked exchange was answered anyway").toHaveLength(0);

      // The owner's side says the same thing from outside: the grant is gone.
      const grants = await paired.owner.rpc<{ grants: Array<{ grantId: string; state: string }> }>("a2a.peer.list", {});
      expect(grants.grants.find((grant) => grant.grantId === paired.paired.grantId)?.state).toBe("revoked");
    },
    CASE_TIMEOUT_MS,
  );
});
