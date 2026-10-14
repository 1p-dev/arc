import { describe, expect, it } from "vitest";
import { buildMSTeamsPollCard, extractMSTeamsPollVote } from "./polls.js";

describe("MS Teams poll id", () => {
  it("builds new cards with the poll-id key", () => {
    const card = buildMSTeamsPollCard({
      question: "Tea or coffee?",
      options: ["Tea", "Coffee"],
      pollId: "poll-9",
    });
    const actions = card.card.actions as Array<{
      data?: Record<string, unknown>;
      msteams?: { value?: Record<string, unknown> };
    }>;
    expect(actions[0]?.data?.playerOnePollId).toBe("poll-9");
    expect(actions[0]?.msteams?.value?.playerOnePollId).toBe("poll-9");
  });

  it("reads a vote from the card's value or its data", () => {
    expect(extractMSTeamsPollVote({ value: { playerOnePollId: "poll-1", choices: "0" } })?.pollId).toBe("poll-1");
    expect(extractMSTeamsPollVote({ value: { data: { playerOnePollId: "poll-1", choices: "0" } } })?.pollId).toBe(
      "poll-1",
    );
    // Control: a payload with no poll id at all is still not a vote.
    expect(extractMSTeamsPollVote({ value: { choices: "0" } })).toBeNull();
  });
});
