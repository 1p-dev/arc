/**
 * Two real instances, one real message, one real answer.
 *
 * Author: lane `{02p}` (section 02 chunk B, the flip and the paired proof). The
 * two-instance harness is `{07}`'s, the pairing helper is `{02n}`'s and the
 * model harness is the repository's own; none of them is edited here.
 *
 * THIS IS THE FILE THE FLIP RESTS ON. Everything in section 02 was tested in
 * pieces -- the mapping, the ingress, the transport, the route, the projection
 * -- and every piece can be green while the two instances disagree about the
 * one thing that matters: whether a person can type into a chat with somebody
 * else's agent and get an answer. Until this passed, `no_transport` was the
 * truthful answer and the roster said so.
 *
 * NOTHING IS ASSERTED FROM WORDING. The reply is a string this test put into
 * the message and the harness echoed back, so it cannot appear in the
 * importer's transcript unless the message genuinely crossed, genuinely reached
 * a model on the OTHER instance and genuinely came back. The counts come from
 * the host's own provider captures, and the privacy claim from the bytes a
 * recording proxy saw at the route.
 *
 * WHERE THE PRIVACY CLAIM IS ASSERTED, and why not on a proxy. Terminating the
 * connection at a third address is exactly what this protocol is built to
 * notice, and it does: pairing through an interposed recording proxy fails at
 * `a2a.pair.approve` with `invalid_code`, measured with the control run both
 * ways. Nothing here weakens anything to get around that. The evidence is taken
 * on the RECEIVING instance instead, which is where "what the peer actually
 * received" genuinely lives: the hosted chat's own transcript, which is built
 * from the message that arrived, and the host's provider captures, which are
 * what its model was handed. Anything private that had crossed would be in one
 * of those two.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readHarnessRequests, waitForAssistantText } from "./harness-provider.js";
import { hostedChatKeys, startPairedConversation, type PairedConversation } from "./paired-conversation.js";

/** Two full boots, two skills-sync blocks, a pairing and four exchanges. */
const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS });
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

describe("a person on one instance talks to an agent on another", () => {
  it(
    "gets the agent's answer back into the chat it was asked from, and wakes the host once",
    async () => {
      // The flip's claim, asserted on the roster rather than on a constant.
      const roster = await paired.requester.rpc<{
        imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }>;
      }>("a2a.imported.list", {});
      const row = roster.imported.find((entry) => entry.localAgentId === paired.paired.importedAgentId);
      expect(row?.dispatchable, JSON.stringify(row)).toBe(true);
      expect(row?.reason).toBeUndefined();

      // The hosting side opened a chat of its own for this conversation, which
      // is what the setup's opening message proved and this names.
      expect(paired.hostedChatKey).toContain(":a2a:");

      const sentinel = `round-trip-${randomUUID().slice(0, 8)}`;
      const answer = await waitForAssistantText({
        instance: paired.requester,
        sessionKey: paired.directChatKey,
        message: `please repeat exactly: ${sentinel}`,
        idempotencyKey: `trip-${sentinel}`,
        contains: sentinel,
        deadlineMs: 8 * 60 * 1000,
        describeFailure: async () => {
          const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" }).catch(() => []);
          return `owner harness saw ${captures.length} provider requests`;
        },
      });
      expect(answer).toContain(sentinel);

      // THE REPLY WAS PROJECTED AND NOT REFLECTED. If the remote agent's answer
      // were submitted back as a prompt, the importer would send it out again:
      // a second user row here and a second message in the hosted chat there.
      // Counted on rows rather than on provider requests, because the hosting
      // instance makes model calls of its own -- auto-titling among them -- and
      // a count of those would fail for a reason that has nothing to do with
      // reflection.
      const mine = await paired.requester.rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
        sessionKey: paired.directChatKey,
        limit: 100,
      });
      const rowsWith = (messages: Array<{ role?: string }> | undefined, role: string) =>
        (messages ?? []).filter((row) => row.role === role && JSON.stringify(row).includes(sentinel)).length;
      expect(rowsWith(mine.messages, "user"), "the reply came back as a new prompt").toBe(1);
      expect(rowsWith(mine.messages, "assistant"), "the reply landed more than once").toBe(1);

      const theirs = await paired.owner.rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
        sessionKey: paired.hostedChatKey,
        limit: 100,
      });
      expect(rowsWith(theirs.messages, "user"), "the hosting side was asked twice").toBe(1);

      // And a model on the OTHER instance really served it, which the transcript
      // cannot say: a turn that died before reaching a provider settles much
      // like one that ran.
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" });
      expect(captures.some((capture) => JSON.stringify(capture.body ?? {}).includes(sentinel))).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "keeps a follow-up in the same two chats",
    async () => {
      const followUp = `follow-up-${randomUUID().slice(0, 8)}`;
      const answer = await waitForAssistantText({
        instance: paired.requester,
        sessionKey: paired.directChatKey,
        message: `please repeat exactly: ${followUp}`,
        idempotencyKey: `follow-${followUp}`,
        contains: followUp,
        deadlineMs: 8 * 60 * 1000,
      });
      expect(answer).toContain(followUp);

      // Same chat on the hosting side: a second conversation would have derived
      // a second key, which is the failure `docs/conversations.md` forbids by
      // name -- separate chats with one remote agent must not merge, and a
      // follow-up must not open a new one.
      expect(await hostedChatKeys(paired.owner)).toEqual([paired.hostedChatKey]);

      // And the importer's chat holds both exchanges.
      const history = await paired.requester.rpc<{ messages?: unknown[] }>("chat.history", {
        sessionKey: paired.directChatKey,
        limit: 100,
      });
      expect(JSON.stringify(history.messages ?? [])).toContain(followUp);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "lets nothing private reach the other instance",
    async () => {
      // What arrived, as the hosting instance recorded it, and what its model
      // was handed. Two independent views of the same crossing.
      const arrived = await paired.owner.rpc<{ messages?: unknown[] }>("chat.history", {
        sessionKey: paired.hostedChatKey,
        limit: 100,
      });
      const served = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" });
      const wire = `${JSON.stringify(arrived.messages ?? [])}\n${JSON.stringify(served.map((capture) => capture.body))}`;

      // The control first: the operator's own words DID arrive, so the
      // assertions below are about a populated capture and not an empty one.
      expect(wire).toContain("please repeat exactly");

      // And none of this did. Each is a thing the projection excludes by name.
      for (const forbidden of [
        "thinking",
        "reasoning",
        "tool_call",
        "toolcall",
        "tool_result",
        "toolresult",
        "openclawsystem",
        "team-chat-guidance",
        "[system]",
        "internal_system",
      ]) {
        expect(wire.toLowerCase(), `"${forbidden}" crossed to the peer`).not.toContain(forbidden);
      }

      // The IMPORTER's own chat key is a local identifier and never the host's
      // business: `docs/conversations.md` keeps session keys private to their
      // instance. The hosted key is the host's own and is expected in its own
      // records, so asserting on it here would be asserting nothing.
      expect(wire).not.toContain(paired.directChatKey);
      expect(wire).not.toContain(paired.paired.importedAgentId);
    },
    CASE_TIMEOUT_MS,
  );
});
