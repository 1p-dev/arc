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

  it("reads a vote on a card posted before the rename, under every key it was built with (ruling 45)", () => {
    // Literal on purpose: Teams hands back the card as it was posted, however long ago.
    const vote = (value: Record<string, unknown>) => extractMSTeamsPollVote({ value: { ...value, choices: "0" } });
    expect(vote({ easyPollId: "poll-1" })?.pollId).toBe("poll-1");
    expect(vote({ openclawPollId: "poll-1" })?.pollId).toBe("poll-1");
    expect(vote({ data: { easyPollId: "poll-1" } })?.pollId).toBe("poll-1");
    expect(vote({ data: { openclawPollId: "poll-1" } })?.pollId).toBe("poll-1");
    expect(vote({ easy: { pollId: "poll-1" } })?.pollId).toBe("poll-1");
    expect(vote({ easy: { poll: { id: "poll-1" } } })?.pollId).toBe("poll-1");
    expect(vote({ openclaw: { pollId: "poll-1" } })?.pollId).toBe("poll-1");
    expect(vote({ openclaw: { poll: { id: "poll-1" } } })?.pollId).toBe("poll-1");
    expect(vote({ data: { easy: { pollId: "poll-1" } } })?.pollId).toBe("poll-1");
    expect(vote({ data: { openclaw: { pollId: "poll-1" } } })?.pollId).toBe("poll-1");
  });

  it("prefers our key over an old one on the same card, and the top level over data", () => {
    expect(
      extractMSTeamsPollVote({ value: { openclawPollId: "old", playerOnePollId: "new", choices: "0" } })?.pollId,
    ).toBe("new");
    expect(
      extractMSTeamsPollVote({ value: { easyPollId: "top", data: { playerOnePollId: "data" }, choices: "0" } })?.pollId,
    ).toBe("top");
  });
});
