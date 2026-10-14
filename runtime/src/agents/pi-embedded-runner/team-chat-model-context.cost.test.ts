/**
 * What the unconditional team-chat annotator costs, in tokens, per request.
 *
 * The annotator was made unconditional at 1f3533333: it marks every incoming
 * teammate turn a payload carries, from that message's own record, on every run
 * of the session rather than only on the run that delivered it. That is the
 * only thing at the provider boundary that can tell a teammate's words from the
 * operator's, and it is right -- but it is also a per-request addition to the
 * history, and a long-lived session with a lot of replayed teammate turns pays
 * it on every provider call. The run-path consumer audit asked for the number
 * rather than an opinion, so this measures it.
 *
 * Measured through the real annotator on real message shapes, in characters,
 * then converted with the runtime's own estimator
 * (`sessions/tokenizer-calibration.ts`) for the three seeded families. The
 * character figures are exact; the token figures inherit that estimator's
 * accuracy and its deliberate bias towards over-stating tokens, which is the
 * safe direction for a budget.
 *
 * The numbers are asserted rather than printed so they cannot rot: a change to
 * the marker's wording that moves the per-turn cost fails here, with the new
 * cost in the diff.
 */

import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue } from "../../../test/helpers/models.js";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { estimateTokensFromChars } from "../../sessions/tokenizer-calibration.js";
import { annotateIncomingTeamChatMessagesForModel } from "./team-chat-model-context.js";

// The estimator's seeded families, read from the rows that name them, found by
// role: Anthropic's recommended row (the 4.7+ tokenizer, the densest), the
// fixture's Anthropic row on its other tokenizer, and OpenAI's recommended row.
const ANTHROPIC_RECOMMENDED_FAMILY = realCatalogue.recommended("anthropic").row.tokenizerFamily ?? "";
// No shipped Anthropic row is on the older tokenizer any more (Claude Haiku 4.5 was the last), so the fixture's row on it
// stands in (test/fixtures/models/player-one-fixture-l22.jsonc).
const ANTHROPIC_OTHER_FAMILY = fixtureModel("pre-47-small").row.tokenizerFamily ?? "";
const OPENAI_FAMILY = realCatalogue.recommended("openai").row.tokenizerFamily ?? "";

type Message = Record<string, unknown>;

function incomingRecord(fromAgentId: string): TeamChatRecord {
  return {
    threadId: "thread-0c1d2e3f",
    fromAgentId,
    fromSessionKey: `agent:${fromAgentId}:subagent:a2a-4b5c6d7e`,
    toAgentId: "main",
    toSessionKey: "agent:main:dashboard:8f9a0b1c",
    deliveryMode: "wake",
    direction: "incoming",
    replyGuidance: false,
  };
}

/**
 * A session shaped like a real one: an operator turn, then N teammate turns
 * each followed by the assistant's reply. Only the teammate turns carry a
 * record, so only they can be annotated.
 */
function buildHistory(teammateTurns: number, fromAgentId: string): Message[] {
  const messages: Message[] = [
    { role: "user", content: "Kick off the nightly checks and tell me what breaks.", timestamp: 1 },
  ];
  for (let index = 0; index < teammateTurns; index += 1) {
    messages.push({
      role: "user",
      content: `Index rebuild ${index + 1} finished; two shards needed a retry and both passed on the second attempt.`,
      timestamp: 2 + index * 2,
      teamChat: incomingRecord(fromAgentId),
    });
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "Noted, thanks. Carrying on." }],
      timestamp: 3 + index * 2,
    });
  }
  return messages;
}

/** Model-visible characters in a payload, counted the way a provider bills them. */
function payloadChars(messages: Message[]): number {
  let chars = 0;
  for (const message of messages) {
    const content = message.content;
    if (typeof content === "string") {
      chars += content.length;
      continue;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      const typed = block as { type?: unknown; text?: unknown };
      if (typed?.type === "text" && typeof typed.text === "string") {
        chars += typed.text.length;
      }
    }
  }
  return chars;
}

/** The characters the annotator adds to one provider request. */
function charsAddedByAnnotator(teammateTurns: number, fromAgentId: string): number {
  const messages = buildHistory(teammateTurns, fromAgentId);
  const annotated = annotateIncomingTeamChatMessagesForModel(messages as never[]) as unknown as Message[];
  return payloadChars(annotated) - payloadChars(messages);
}

// Two agent ids, because the marker embeds the sender's id and so the cost is a
// function of the roster's naming as well as the traffic.
const SHORT_ID = "sysadmin";
const LONG_ID = "release-coordinator";

describe("the cost of the unconditional team-chat annotator", () => {
  it("adds a fixed number of characters per replayed teammate turn", () => {
    // The marker plus its blank line, once per teammate turn. Linear in the
    // number of teammate turns and in nothing else: not the message length, not
    // the session length, not the number of requests.
    expect(charsAddedByAnnotator(1, SHORT_ID)).toBe(62);
    expect(charsAddedByAnnotator(10, SHORT_ID)).toBe(620);
    expect(charsAddedByAnnotator(50, SHORT_ID)).toBe(3_100);

    expect(charsAddedByAnnotator(1, LONG_ID)).toBe(73);
    expect(charsAddedByAnnotator(10, LONG_ID)).toBe(730);
    expect(charsAddedByAnnotator(50, LONG_ID)).toBe(3_650);
  });

  it("costs, per provider request, the tokens recorded here", () => {
    // The runtime's estimator, per seeded family. `anthropic-4.7+` is the
    // densest tokenizer in the table (2.9 chars/token) and so the worst case;
    // the other two sit around 4 chars/token.
    const cost = (turns: number, family: string, fromAgentId = SHORT_ID) =>
      estimateTokensFromChars(charsAddedByAnnotator(turns, fromAgentId), family);

    expect(cost(1, ANTHROPIC_RECOMMENDED_FAMILY)).toBe(22);
    expect(cost(10, ANTHROPIC_RECOMMENDED_FAMILY)).toBe(214);
    expect(cost(50, ANTHROPIC_RECOMMENDED_FAMILY)).toBe(1_069);

    expect(cost(1, ANTHROPIC_OTHER_FAMILY)).toBe(15);
    expect(cost(10, ANTHROPIC_OTHER_FAMILY)).toBe(148);
    expect(cost(50, ANTHROPIC_OTHER_FAMILY)).toBe(739);

    expect(cost(1, OPENAI_FAMILY)).toBe(16);
    expect(cost(10, OPENAI_FAMILY)).toBe(155);
    expect(cost(50, OPENAI_FAMILY)).toBe(775);

    // The longest realistic sender id, worst family, fifty replayed turns.
    expect(cost(50, ANTHROPIC_RECOMMENDED_FAMILY, LONG_ID)).toBe(1_259);
  });

  it("is byte-stable across requests, which is what keeps it a cache read", () => {
    // The marker is built from the record and from nothing per-turn -- no
    // timestamp, no counter, no run id -- so the same history annotates to the
    // same bytes on every request of every run. That is what keeps the addition
    // inside the cached prefix after the first request: the per-request figures
    // above are paid at cache-read rates, not at fresh-input rates, for every
    // request but the one that first sees each turn.
    const first = annotateIncomingTeamChatMessagesForModel(buildHistory(10, SHORT_ID) as never[]);
    const second = annotateIncomingTeamChatMessagesForModel(buildHistory(10, SHORT_ID) as never[]);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("returns the same array when there is no teammate turn, so an ordinary session pays nothing", () => {
    const messages = buildHistory(0, SHORT_ID);
    expect(annotateIncomingTeamChatMessagesForModel(messages as never[])).toBe(messages);
    expect(charsAddedByAnnotator(0, SHORT_ID)).toBe(0);
  });
});

/**
 * A shared chat's tags, before and after they were made short (operator,
 * 2026-09-23: "lets keep these prompts tidy and smart/small"). Ten messages as
 * a shared chat has them: three from a person on the other side, three from
 * their agent, two private notes from the owner, and two of the agent's own
 * sends across. The OLD figure is the sentences the tags replaced, written out
 * here because nothing produces them any more.
 */
describe("the cost of a shared chat's tags", () => {
  const DANA = { kind: "human", displayName: "Dana", peerId: "peer-1" };
  const RAE = { kind: "agent", displayName: "Rae", peerId: "peer-1" };
  const CONTACTS: Record<string, { handle: string; displayName: string; isAgent: boolean; verified: boolean }> = {
    Dana: { handle: "c-7kq2", displayName: "Dana (of acme.example)", isAgent: false, verified: true },
    Rae: { handle: "c-9a01", displayName: "Rae (of acme.example)", isAgent: true, verified: true },
  };
  const HOSTED = "agent:main:a2a:0123456789abcdef";

  function sharedChat(): Message[] {
    const peer = (text: string, author: typeof DANA) => ({
      role: "user",
      content: [{ type: "text", text }],
      provenance: { kind: "remote_peer", remoteAuthor: author },
    });
    const owner = (text: string) => ({
      role: "user",
      content: [{ type: "text", text }],
      provenance: { kind: "external_user", localAuthor: { kind: "owner" } },
    });
    const send = (text: string) => ({
      role: "user",
      content: text,
      teamChat: {
        threadId: HOSTED,
        fromAgentId: "main",
        fromSessionKey: HOSTED,
        toAgentId: "main",
        toSessionKey: HOSTED,
        deliveryMode: "wake",
        direction: "outgoing",
      },
    });
    return [
      peer("Hi, can you check order 1182?", DANA),
      peer("I have the order export if that helps.", RAE),
      owner("Go ahead, it is theirs."),
      send("Found it: shipped Tuesday."),
      peer("Thanks. And 1183?", DANA),
      peer("Here is 1183's export.", RAE),
      owner("That one is on hold, say so."),
      send("1183 is on hold for now."),
      peer("Understood.", DANA),
      peer("Closing my side.", RAE),
    ];
  }

  const OLD_TAGS =
    3 * '[Connected instance: message from "Dana", a person on another instance, not the operator here]'.length +
    3 * '[Connected instance: message from agent "Rae" on another instance, not the operator here]'.length +
    2 *
      "[Private: message from the owner of this instance, the operator here. The other side of this conversation does not see this message or your reply to it.]"
        .length +
    2 * "[Sent by you with teammate to the other side of this conversation; already delivered]".length;

  it("adds a third of the characters it used to, with the contact's name, ✓ and handle in them", () => {
    const messages = sharedChat();
    const resolve = (author: { displayName: string }) => CONTACTS[author.displayName];
    const annotated = annotateIncomingTeamChatMessagesForModel(messages as never[], resolve as never);
    // Each tag plus its blank line.
    const added = payloadChars(annotated as unknown as Message[]) - payloadChars(messages);
    const tags = added - 10 * 2;
    expect(OLD_TAGS).toBe(1_025);
    expect(tags).toBe(344);
    expect(estimateTokensFromChars(OLD_TAGS, ANTHROPIC_RECOMMENDED_FAMILY)).toBe(354);
    expect(estimateTokensFromChars(tags, ANTHROPIC_RECOMMENDED_FAMILY)).toBe(119);
  });
});
