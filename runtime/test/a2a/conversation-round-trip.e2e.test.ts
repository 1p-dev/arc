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
 * THE PROXY IS NOT A MAN IN THE MIDDLE. The hosting instance is told the
 * proxy's URL is its public URL, so the share link a person pastes names it and
 * the peer signs for it; the proxy forwards every header unchanged. That is the
 * only way to assert on what CROSSED rather than on what was rendered.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readHarnessRequests, waitForAssistantText } from "./harness-provider.js";
import { hostedChatKeys, startPairedConversation, type PairedConversation } from "./paired-conversation.js";

/** Two full boots, two skills-sync blocks, a pairing and four exchanges. */
const SUITE_TIMEOUT_MS = 30 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;

let paired: PairedConversation;

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS });
}, SUITE_TIMEOUT_MS);

afterAll(async () => {
  await paired?.stop();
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

      // ONE host turn, not two. A reply submitted back as a prompt would start a
      // second turn on the hosting side, and the host's own provider captures
      // are where that shows -- a transcript cannot tell you it did not happen.
      // Counted on the sentinel, so an unrelated boot turn cannot inflate it.
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" });
      const carryingTheSentinel = captures.filter((capture) => JSON.stringify(capture.body ?? {}).includes(sentinel));
      expect(carryingTheSentinel.length, "the reply was reflected back as a new prompt").toBe(1);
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
    "puts nothing private on the wire",
    async () => {
      const bodies = paired.proxy.bodiesFor("/__a2a__/agent");
      expect(bodies.length, "no A2A protocol request reached the proxy at all").toBeGreaterThan(0);
      const wire = bodies.join("\n");

      // The control first: the operator's own words DID cross, so the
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

      // A local session key is a local identifier and never a peer's business:
      // `docs/conversations.md` keeps them private to their instance.
      expect(wire).not.toContain(paired.hostedChatKey);
      expect(wire).not.toContain(paired.directChatKey);
    },
    CASE_TIMEOUT_MS,
  );
});
