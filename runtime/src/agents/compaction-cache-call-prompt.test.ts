import { describe, expect, it } from "vitest";
import {
  appendCompactionHistoryReachLine,
  compactionHistoryReachLine,
  renderCompactionCacheCallInstruction,
} from "./compaction-cache-call-prompt.js";
import {
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS,
  PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
  decodePlayerOneCompactionResponse,
} from "./compaction-prompt.js";

describe("the instruction of a compaction call that reuses the turn's request", () => {
  const instruction = renderCompactionCacheCallInstruction();

  it("opens with its own purpose marker, which the development providers recognize the call by", () => {
    expect(instruction.split("\n")[0]).toBe(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER);
    expect(instruction).not.toContain(PLAYER_ONE_COMPACTION_PURPOSE_MARKER);
  });

  it("asks for the same eight headings the summary is read by", () => {
    for (const heading of PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS) {
      expect(instruction).toContain(heading);
    }
  });

  it("leaves no placeholder unfilled", () => {
    expect(instruction).not.toMatch(/\{[A-Z_]+\}/u);
  });

  it("asks for no citation on each item and names no entry marker, since the history carries none", () => {
    expect(instruction).not.toContain("fromEntryId");
    expect(instruction).not.toContain("player-one-entry");
  });

  it("is the same text on every render, so its size is known before the cut is chosen", () => {
    expect(renderCompactionCacheCallInstruction()).toBe(instruction);
  });

  it("names the size the caller asks for", () => {
    const rendered = renderCompactionCacheCallInstruction({ targetTokens: 4_000 });
    expect(rendered).toContain("Use approximately 4,000 tokens");
    expect(rendered).toContain(
      "Spend the budget on intent, reasons, evidence, decisions and exact identifiers, never repetition or filler.",
    );
  });
});

describe("the line that says the full history is still reachable", () => {
  const only =
    (...names: string[]) =>
    (tool: string) =>
      names.includes(tool);

  it.each([
    {
      name: "both tools",
      reachable: only("context_search", "sessions_history"),
      has: ["`context_search`", "`sessions_history`"],
    },
    { name: "search only", reachable: only("context_search"), has: ["`context_search`"] },
    { name: "history only", reachable: only("sessions_history"), has: ["`sessions_history`"] },
    { name: "neither", reachable: only(), has: [] },
  ])("names only the tools the session can reach: $name", ({ reachable, has }) => {
    const line = compactionHistoryReachLine(reachable);
    expect(line).toContain("still in the transcript");
    for (const tool of ["`context_search`", "`sessions_history`"]) {
      expect(line.includes(tool), tool).toBe(has.includes(tool));
    }
  });

  it("ends the summary, and leaves it a summary the runtime still reads", () => {
    const summary = appendCompactionHistoryReachLine("## Goal\n- ship it\n", only("context_search"));
    expect(summary).toBe(`## Goal\n- ship it\n\n${compactionHistoryReachLine(only("context_search"))}`);
    expect(decodePlayerOneCompactionResponse(summary).ok).toBe(true);
  });
});
