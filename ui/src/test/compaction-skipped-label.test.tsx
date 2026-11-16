import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:skipped" }),
}));

import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import { compactionBarTitle, isRefusedSkip } from "@/lib/compaction-bar";
import { deriveCompactionEpisode, type CompactionEpisode } from "@/lib/compaction-episode";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";

// The chat's card labelled every skip "Compaction not needed", refusals included, so on a chat whose prompt is bigger
// than the window the card said "not needed" while the settings modal said it was refused. The runtime now marks a
// needless skip's status entry (`data.needless: true`); the card says "not needed" for that, words a refusal as one, and
// reads an entry that carries no mark (one from before) by its reason with the runtime's rule, which the settings modal
// uses too (lib/compaction-needless.ts).

afterEach(cleanup);

const skipped = (over: Partial<CompactionEpisode> = {}): CompactionEpisode => ({
  id: "op-skip",
  operationId: "op-skip",
  state: "skipped",
  phase: "skipped",
  requestSource: "user",
  ...over,
});

describe("the label of a skipped compaction", () => {
  it("says not needed for a skip the runtime marks as needless", () => {
    expect(compactionBarTitle(skipped({ needless: true }))).toBe("Compaction not needed");
    // Whatever its reason says: the mark is the runtime's own word.
    expect(compactionBarTitle(skipped({ needless: true, reason: "nothing_to_compact" }))).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ needless: true, reason: "base_prompt_exceeds_model_window" }))).toBe("Compaction not needed");
  });

  it("words a skip the runtime says was not needless as a refusal", () => {
    expect(compactionBarTitle(skipped({ needless: false }))).toBe("Compaction not possible");
    expect(compactionBarTitle(skipped({ needless: false, reason: "nothing to compact" }))).toBe("Compaction not possible");
  });

  it("reads an entry with no mark by the runtime's rule: no reason, or a needless one, is not needed", () => {
    expect(compactionBarTitle(skipped())).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ reason: "no real conversation messages" }))).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ reason: "no_real_history" }))).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ reason: "nothing to compact" }))).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ reason: "Nothing_To_Compact" }))).toBe("Compaction not needed");
    expect(compactionBarTitle(skipped({ reason: "context already compacted recently" }))).toBe("Compaction not needed");
  });

  it("reads an unmarked skip whose reason the rule does not call needless as a refusal, as the runtime's own card does", () => {
    // The runtime's words for such a skip are "did not reduce the thread": not a need that was not there.
    expect(compactionBarTitle(skipped({ reason: "a reason it does not know" }))).toBe("Compaction not possible");
  });

  it.each([
    "base_prompt_exceeds_model_window",
    "newest_turn_exceeds_model_window",
    "keep_recent_consumed_history",
    "summary_request_overflow",
    "no compaction model resolved",
    "no API key for the compaction model",
    "forced cut not atomic: a tool result is split",
    "marker preparation failed",
    "missing active operation id",
  ])("words an unmarked skip for the refusal %s as one", (reason) => {
    expect(isRefusedSkip({ reason })).toBe(true);
    expect(compactionBarTitle(skipped({ reason }))).toBe("Compaction not possible");
  });

  it("leaves every other state's label as it was", () => {
    for (const [state, title] of [
      ["requested", "Compaction requested"],
      ["running", "Compacting"],
      ["completed", "Context compacted"],
      ["cancelled", "Compaction stopped"],
      ["failed", "Compaction failed"],
    ] as const) {
      expect(compactionBarTitle({ state, needless: false, reason: "base_prompt_exceeds_model_window" }), state).toBe(title);
    }
  });
});

describe("the entries", () => {
  const edge = (over: Record<string, unknown>) => ({ id: "e1", state: "skipped" as const, operationId: "op-skip", ...over });

  it("carry the mark onto the episode, from the skipped edge", () => {
    expect(deriveCompactionEpisode([edge({ state: "requested" }), edge({ id: "e2", needless: true })])?.needless).toBe(true);
    expect(deriveCompactionEpisode([edge({ state: "requested" }), edge({ id: "e2", needless: false })])?.needless).toBe(false);
  });

  it("carry no mark for an old entry, and read nothing else for one", () => {
    const old = deriveCompactionEpisode([edge({ state: "requested" }), edge({ id: "e2", reason: "no real conversation messages" })]);
    expect(old).not.toHaveProperty("needless");
    expect(compactionBarTitle(old as CompactionEpisode)).toBe("Compaction not needed");
    // A mark that is not a boolean is no mark.
    expect(deriveCompactionEpisode([edge({ needless: "yes" })])).not.toHaveProperty("needless");
  });

  it("reach the card from the transcript's own rows, marked and not", () => {
    const row = (id: string, seq: number, state: string, data: Record<string, unknown> = {}): RawChatMessage =>
      ({
        role: "system",
        content: `[system] Conversation compaction ${state}.`,
        messageId: id,
        transcriptSeqs: [seq],
        entryLocators: [{ entryId: id }],
        system: { type: "compaction", severity: "info", data: { source: "compaction", event: "status", state, operationId: `op-${id}`, ...data } },
      }) as RawChatMessage;
    const titlesOf = (rows: RawChatMessage[]) =>
      convertToThreadMessages(rows).flatMap((message) => {
        const custom = (message.metadata?.custom ?? {}) as { timelineAfter?: Array<{ custom?: { compactionEpisode?: CompactionEpisode } }> };
        return (custom.timelineAfter ?? []).flatMap((entry) => (entry.custom?.compactionEpisode ? [compactionBarTitle(entry.custom.compactionEpisode)] : []));
      });
    const anchor = (id: string, seq: number) => ({ role: "assistant", content: "Earlier.", messageId: id, transcriptSeqs: [seq] }) as RawChatMessage;

    expect(titlesOf([anchor("sk-a1", 1), row("sk-r1", 2, "requested"), row("sk-s1", 3, "skipped", { reason: "nothing_to_compact", needless: true })])).toEqual([
      "Compaction not needed",
    ]);
    expect(titlesOf([anchor("sk-a2", 11), row("sk-r2", 12, "requested"), row("sk-s2", 13, "skipped", { reason: "base_prompt_exceeds_model_window", needless: false })])).toEqual([
      "Compaction not possible",
    ]);
    // An entry from before the mark, with a needless reason.
    expect(titlesOf([anchor("sk-a3", 21), row("sk-r3", 22, "requested"), row("sk-s3", 23, "skipped", { reason: "no real conversation messages" })])).toEqual([
      "Compaction not needed",
    ]);
  });
});

describe("the card", () => {
  it("shows the label for the skip it is", () => {
    const { unmount } = render(<CompactionEpisodeCard episode={skipped({ needless: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Compaction not needed");
    unmount();

    render(<CompactionEpisodeCard episode={skipped({ needless: false, reason: "base_prompt_exceeds_model_window" })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Compaction not possible");
    expect(screen.getByRole("status")).not.toHaveTextContent("Compaction not needed");
    // The chip a person sees says it too, not only the live region.
    const chip = Array.from(document.querySelectorAll<HTMLElement>("[data-compaction-row] .compaction-chip")).find((element) => element.dataset.active === "true");
    expect(chip).toHaveTextContent("Compaction not possible");
  });
});
