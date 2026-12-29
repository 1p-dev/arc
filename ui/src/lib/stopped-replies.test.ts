import { describe, expect, it } from "vitest";
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import {
  captureStoppedReply,
  drawStoppedReplies,
  indexBelowStoppedReply,
  settleStoppedReplies,
  type StoppedReply,
} from "@/lib/stopped-replies";

const at = (seq: number) => ({ messageId: `m${seq}`, transcriptSeqs: [seq] });
const person = (seq: number, content: string, clientId?: string): RawChatMessage => ({
  role: "user", content, ...at(seq), ...(clientId ? { clientId } : {}),
});
const reply = (seq: number, content: string | ChatContentBlock[]): RawChatMessage => ({
  role: "assistant", content, ...at(seq),
});
const stoppedRow = (seq: number, content: string): RawChatMessage => ({
  ...reply(seq, content), failedAttempt: { reason: "aborted" },
});
const notice = (seq: number): RawChatMessage => ({
  ...reply(seq, "[Response interrupted by user]"), system: { type: "abort", severity: "info" },
});
const shown = (...content: ChatContentBlock[]): RawChatMessage => ({ role: "assistant", content, liveTail: true });
const words = (text: string): ChatContentBlock => ({ type: "text", text });
const call = (id: string): ChatContentBlock => ({ type: "tool_use", id, name: "exec", input: {} });
const result = (id: string): ChatContentBlock => ({ type: "tool_result", tool_use_id: id, content: "ok" });

function stop(rows: RawChatMessage[], message: RawChatMessage, pendingSendId?: string): StoppedReply {
  const kept = captureStoppedReply({ shown: message, rows, pendingSendId });
  if (!kept) throw new Error("nothing was kept");
  return kept;
}
const texts = (rows: RawChatMessage[]) =>
  rows.map((row) =>
    typeof row.content === "string" ? row.content : row.content.map((block) => block.text ?? block.type).join("|"),
  );

describe("what is kept at a stop", () => {
  const rows = [person(1, "go")];

  it.each([
    ["no reply on screen", null],
    ["no words yet", shown()],
    ["only thinking", shown({ type: "thinking", thinking: "hm" })],
    ["only a tool call that had not finished", shown(call("t1"))],
  ])("nothing with %s", (_what, message) => {
    expect(captureStoppedReply({ shown: message, rows })).toBeNull();
  });

  it("nothing when the stopped row came before the news of the stop", () => {
    expect(captureStoppedReply({ shown: shown(words("half")), rows: [...rows, stoppedRow(2, "half a")] })).toBeNull();
  });

  it("the words and the tools on screen, no longer as a live reply", () => {
    const kept = stop(rows, shown(words("half"), call("t1"), result("t1"), call("t2")));
    expect(kept.message.liveTail).toBeUndefined();
    expect(kept.message.content).toHaveLength(4);
  });
});

describe("the saved row takes the place of the kept words", () => {
  const before = [person(1, "go")];
  const kept = stop(before, shown(words("half an ans")));

  it("draws the words until then, and only the row after", () => {
    expect(texts(drawStoppedReplies(before, [kept]))).toEqual(["go", "half an ans"]);
    const saved = [...before, stoppedRow(2, "half an answer")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });

  it("when the row says the words in another form", () => {
    const saved = [...before, stoppedRow(2, "Half an answer.")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });

  it("not for the notice alone: the words stay above it", () => {
    expect(texts(drawStoppedReplies([...before, notice(2)], [kept]))).toEqual([
      "go", "half an ans", "[Response interrupted by user]",
    ]);
  });

  it("not for an earlier message of the same run", () => {
    const rows = [...before, reply(2, "Looking."), { ...reply(3, ""), role: "toolResult" as const, toolCallId: "t1" }];
    const later = stop(rows, shown(words("It says")));
    expect(texts(drawStoppedReplies(rows, [later])).join("|")).toContain("It says");
    const saved = [...rows, stoppedRow(4, "It says no")];
    expect(drawStoppedReplies(saved, [later])).toBe(saved);
  });
});

describe("only rows of the stopped turn count", () => {
  it("an earlier reply with the same words does not make it go", () => {
    const rows = [person(1, "a"), reply(2, "Done."), person(3, "b")];
    const kept = stop(rows, shown(words("Done.")));
    expect(texts(drawStoppedReplies(rows, [kept]))).toEqual(["a", "Done.", "b", "Done."]);
  });

  it("nor does an earlier stop's row, or its notice", () => {
    const rows = [person(1, "a"), stoppedRow(2, "Yes"), notice(3), person(4, "b")];
    const kept = stop(rows, shown(words("Yes")));
    expect(texts(drawStoppedReplies(rows, [kept])).at(-1)).toBe("Yes");
  });

  it("nor does a reply written after the next message", () => {
    const rows = [person(1, "a")];
    const kept = stop(rows, shown(words("Yes")));
    expect(texts(drawStoppedReplies([...rows, person(2, "b"), reply(3, "Yes")], [kept]))).toEqual(["a", "Yes", "b", "Yes"]);
  });

  it("finds the turn by its send when the send had no row at the stop", () => {
    const rows = [person(1, "a"), reply(2, "Yes")];
    const kept = stop(rows, shown(words("Yes")), "send-2");
    const landed = [...rows, person(3, "b", "send-2")];
    expect(texts(drawStoppedReplies(landed, [kept]))).toEqual(["a", "Yes", "b", "Yes"]);
    const saved = [...landed, stoppedRow(4, "Yes")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });
});

describe("two stops in a row", () => {
  it.each([
    ["the same words", "Yes", "Yes"],
    ["the first in the second", "Yes", "Yes, all of it"],
    ["the second in the first", "Yes, all of it", "Yes"],
  ])("each find their own row, with %s", (_what, first, second) => {
    const one = stop([person(1, "a")], shown(words(first)));
    const open = [person(1, "a"), person(4, "b")];
    const two = stop(open, shown(words(second)));
    const both = [one, two];
    expect(texts(drawStoppedReplies(open, both))).toEqual(["a", first, "b", second]);

    const firstSaved = [person(1, "a"), stoppedRow(2, first), notice(3), person(4, "b")];
    expect(texts(drawStoppedReplies(firstSaved, both)).filter((text) => text === second)).toHaveLength(
      first === second ? 2 : 1,
    );
    expect(texts(drawStoppedReplies(firstSaved, both)).at(-1)).toBe(second);

    const allSaved = [...firstSaved, stoppedRow(5, second), notice(6)];
    expect(drawStoppedReplies(allSaved, both)).toBe(allSaved);
    expect(settleStoppedReplies(allSaved, both)).toHaveLength(0);
  });
});

describe("a tool still running at the stop", () => {
  const before = [person(1, "go")];
  const kept = stop(before, shown(words("Checking"), call("t1")));

  it("keeps the unfinished call with the words, and both go with the saved row", () => {
    expect(texts(drawStoppedReplies(before, [kept])).at(-1)).toBe("Checking|tool_use");
    const saved = [...before, stoppedRow(2, "Checking")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });
});

describe("when the stops are forgotten", () => {
  const before = [person(1, "go")];
  const kept = [stop(before, shown(words("half")))];

  it("keeps the same list while nothing is saved", () => {
    expect(settleStoppedReplies(before, kept)).toBe(kept);
  });

  it("marks a saved one until its turn has ended, then forgets it", () => {
    const marked = settleStoppedReplies([...before, stoppedRow(2, "half")], kept);
    expect(marked.map((one) => one.saved)).toEqual([true]);
    expect(settleStoppedReplies([...before, stoppedRow(2, "half"), notice(3)], marked)).toHaveLength(0);
  });

  it("does not draw a saved one again when its rows leave the loaded window", () => {
    const marked = settleStoppedReplies([...before, stoppedRow(2, "half")], kept);
    const window = [person(9, "later")];
    expect(drawStoppedReplies(window, marked)).toBe(window);
  });
});

describe("a turn longer than the loaded window", () => {
  const loaded = [reply(50, "Step one."), reply(51, "Step two.")];
  const older = [person(1, "a"), reply(2, "Half."), person(3, "go"), reply(49, "Step zero.")];
  const kept = stop(loaded, shown(words("Half")));

  it("keeps its place at the end when older rows come in front", () => {
    const rows = [...older, ...loaded];
    expect(texts(drawStoppedReplies(rows, [kept])).at(-1)).toContain("Half");
    expect(texts(drawStoppedReplies(rows, [kept])).slice(0, 4)).toEqual(["a", "Half.", "go", "Step zero."]);
    const saved = [...rows, stoppedRow(52, "Half")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });

  it("stays when the turn's first row leaves the window, and goes when all the page knew has left", () => {
    const early = stop([person(48, "go"), ...loaded], shown(words("Half")));
    expect(texts(drawStoppedReplies(loaded, [early])).at(-1)).toContain("Half");
    const later = [person(90, "later")];
    expect(drawStoppedReplies(later, [early])).toBe(later);
  });

  it("remembers where the send's own row landed, for when that row leaves the window", () => {
    const early = stop([person(1, "a")], shown(words("Half")), "send-2");
    const placed = settleStoppedReplies([person(1, "a"), person(2, "b", "send-2")], [early]);
    expect(placed[0]).toMatchObject({ afterSeq: 2, saved: false });
    expect(placed[0].turnClientId).toBeUndefined();
    const later = [person(90, "later")];
    expect(drawStoppedReplies(later, placed)).toBe(later);
  });
});

describe("the agent's own message to a teammate", () => {
  const toTeammate = (row: RawChatMessage): RawChatMessage => ({
    ...row,
    teamChat: { threadId: "t", fromAgentId: "a", fromSessionKey: "k", toAgentId: "b", deliveryMode: "next-turn", direction: "outgoing" },
  });
  const preview = toTeammate({ role: "user", content: "Please check", messageId: "live-team-chat:1" });

  it("is part of the turn, before it has a position and after", () => {
    const rows = [person(1, "go"), preview];
    const kept = stop(rows, shown(words("Asked them")));
    expect(texts(drawStoppedReplies(rows, [kept]))).toEqual(["go", "Please check", "Asked them"]);
    const saved = [person(1, "go"), toTeammate(person(2, "Please check")), stoppedRow(3, "Asked them")];
    expect(drawStoppedReplies(saved, [kept])).toBe(saved);
  });
});

describe("a message sent right after the stop", () => {
  const before = [person(1, "a")];
  const kept = stop(before, shown(words("half")));

  it("goes under the rows of the stopped turn as they land", () => {
    expect(indexBelowStoppedReply(before, 1, kept)).toBe(1);
    expect(indexBelowStoppedReply([...before, stoppedRow(2, "half")], 1, kept)).toBe(2);
    expect(indexBelowStoppedReply([...before, stoppedRow(2, "half"), notice(3)], 1, kept)).toBe(3);
  });

  it("finds the words that are written down below its own row", () => {
    const rows = [...before, person(2, "b"), stoppedRow(3, "half"), notice(4)];
    expect(drawStoppedReplies(rows, [kept])).toBe(rows);
  });
});
