import { describe, expect, it } from "vitest";
import { buildMSTeamsPollCard, extractMSTeamsPollVote } from "./polls.js";

/**
 * R2 lane C: the poll id carried in an Adaptive Card is dual-named.
 *
 * `openclawPollId` is a key inside the card's `Action.Submit` data and its
 * `msteams.value`. Teams stores the card with the message, so the key that
 * comes BACK on a vote is whatever the card was built with, however long ago.
 * A poll posted before this change is voted on after it.
 *
 * So the reader takes both spellings (Easy first) and the builder writes the
 * Easy one. Nothing rewrites a stored card, and nothing needs to: the reader
 * already walked a chain of fallbacks, and this adds two rungs to it rather
 * than replacing the chain.
 */
describe("MS Teams poll id: easy emitted, openclaw accepted", () => {
  it("builds new cards with the Easy key", () => {
    const card = buildMSTeamsPollCard({
      question: "Tea or coffee?",
      options: ["Tea", "Coffee"],
      pollId: "poll-9",
    });
    const actions = card.card.actions as Array<{
      data?: Record<string, unknown>;
      msteams?: { value?: Record<string, unknown> };
    }>;
    expect(actions[0]?.data?.easyPollId).toBe("poll-9");
    expect(actions[0]?.msteams?.value?.easyPollId).toBe("poll-9");
  });

  it("reads a vote from a card built under either spelling", () => {
    expect(
      extractMSTeamsPollVote({ value: { easyPollId: "poll-1", choices: "0" } })?.pollId,
    ).toBe("poll-1");
    expect(
      extractMSTeamsPollVote({ value: { openclawPollId: "poll-1", choices: "0" } })?.pollId,
    ).toBe("poll-1");
    expect(
      extractMSTeamsPollVote({ value: { data: { easyPollId: "poll-1", choices: "0" } } })?.pollId,
    ).toBe("poll-1");
    expect(
      extractMSTeamsPollVote({ value: { data: { openclawPollId: "poll-1", choices: "0" } } })
        ?.pollId,
    ).toBe("poll-1");
    // Control: a payload with no poll id at all is still not a vote.
    expect(extractMSTeamsPollVote({ value: { choices: "0" } })).toBeNull();
  });
});
