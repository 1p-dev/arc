import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readCompactEnd } from "@/components/chat-settings/compaction/compact-now";
import { isRefusedSkip } from "@/lib/compaction-bar";
import {
  NEEDLESS_SKIP_PHRASES,
  NEEDLESS_SKIP_REASONS,
  isNeedlessCompactionSkip,
  readNeedless,
} from "@/lib/compaction-needless";

/**
 * There is one rule for "nothing needed compacting", as against a refusal, and the runtime owns it
 * (`isNeedlessCompactionSkip`, runtime/src/agents/compaction-status.ts). The chat's card and the settings modal's
 * "Compact now" used to keep a rule each, and they disagreed: the card said "not needed" for a reason the modal called a
 * failure to try again. Both read `lib/compaction-needless.ts`, which is a copy of the runtime's, and the last test here
 * reads the runtime's source and fails when the two differ.
 */

describe("the one rule for a needless skip", () => {
  it("is needless for no reason, and for each reason and phrase the runtime lists, in any case", () => {
    expect(isNeedlessCompactionSkip(undefined)).toBe(true);
    expect(isNeedlessCompactionSkip(null)).toBe(true);
    for (const reason of NEEDLESS_SKIP_REASONS) {
      expect(isNeedlessCompactionSkip(reason), reason).toBe(true);
      expect(isNeedlessCompactionSkip(`  ${reason.toUpperCase()} `), reason).toBe(true);
    }
    for (const phrase of NEEDLESS_SKIP_PHRASES) {
      expect(isNeedlessCompactionSkip(`context engine said: ${phrase} (3 messages)`), phrase).toBe(true);
    }
  });

  it("is not needless for a refusal, or for a reason the rule does not know", () => {
    for (const reason of [
      "base_prompt_exceeds_model_window",
      "newest_turn_exceeds_model_window",
      "keep_recent_consumed_history",
      "summary_request_overflow",
      "forced cut not atomic: a tool result is split",
      "provider_failed",
      "a reason it does not know",
    ]) {
      expect(isNeedlessCompactionSkip(reason), reason).toBe(false);
    }
  });

  it("reads the runtime's mark first, whichever way it says, and the reason only for an entry with none", () => {
    expect(readNeedless(true, "base_prompt_exceeds_model_window")).toBe(true);
    expect(readNeedless(false, "nothing to compact")).toBe(false);
    expect(readNeedless(false, undefined)).toBe(false);
    // A mark that is not a boolean is no mark.
    expect(readNeedless("yes", "nothing to compact")).toBe(true);
    expect(readNeedless(undefined, "keep_recent_consumed_history")).toBe(false);
    expect(readNeedless(undefined, undefined)).toBe(true);
  });

  it("is the rule the card and the modal both read, so they agree on every reason", () => {
    const reasons = [
      undefined,
      "no real conversation messages",
      "no_real_history",
      "nothing to compact",
      "nothing_to_compact",
      "Nothing To Compact",
      "already compacted recently",
      "below threshold",
      "base_prompt_exceeds_model_window",
      "keep_recent_consumed_history",
      "provider_failed",
    ];
    for (const reason of reasons) {
      const card = !isRefusedSkip({ reason });
      // The modal reads an end, which says no reason as no reason, and is not asked about one that says nothing.
      const modal = readCompactEnd({ completed: false, declined: true, ...(reason === undefined ? {} : { reason }) }).benign;
      if (reason !== undefined) expect(modal, `${reason}: modal against card`).toBe(card);
      expect(card, String(reason)).toBe(isNeedlessCompactionSkip(reason));
    }
  });

  it("is read by the modal from the end's own mark first, true or false", () => {
    expect(readCompactEnd({ completed: false, declined: true, benign: true, reason: "provider_failed" }).benign).toBe(true);
    expect(readCompactEnd({ completed: false, declined: true, benign: false, reason: "nothing to compact" }).benign).toBe(false);
    // An end that says nothing of why says nothing of it being benign.
    expect(readCompactEnd({ completed: false, declined: true }).benign).toBe(false);
  });
});

describe("the copy against the runtime's rule", () => {
  // `../runtime` from the UI's own directory, where the tests run, as the other pins of runtime source read it.
  const source = readFileSync("../runtime/src/agents/compaction-status.ts", "utf8");

  const quoted = (block: string) => [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  const reasonsBlock = source.match(/const NEEDLESS_SKIP_REASONS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/)?.[1];
  const phrasesBlock = source.match(/const NEEDLESS_SKIP_PHRASES[^=]*=\s*\[([\s\S]*?)\]/)?.[1];

  it("finds the runtime's reasons", () => {
    expect(reasonsBlock, "the runtime's NEEDLESS_SKIP_REASONS is no longer a set of strings in compaction-status.ts").toBeDefined();
    expect(quoted(reasonsBlock ?? "").length).toBeGreaterThan(0);
  });

  it("lists every reason the runtime lists as needless, and every phrase", () => {
    for (const reason of quoted(reasonsBlock ?? "")) {
      expect(isNeedlessCompactionSkip(reason), `the runtime calls "${reason}" needless, the UI does not`).toBe(true);
    }
    for (const phrase of quoted(phrasesBlock ?? "")) {
      expect(isNeedlessCompactionSkip(`x ${phrase} x`), `the runtime calls the phrase "${phrase}" needless, the UI does not`).toBe(true);
    }
  });

  it("lists nothing the runtime does not, once the runtime names its phrases", () => {
    // A runtime that predates the rule's phrases (runtime commit 2d971a9290, "every skip is marked needless or not") has two
    // reasons and no phrase list, and the UI's copy is then wider than it, which is the above and no more. From that commit
    // on the two are equal, and this holds them so.
    if (phrasesBlock === undefined) return;
    expect([...NEEDLESS_SKIP_REASONS].sort()).toEqual(quoted(reasonsBlock ?? "").sort());
    expect([...NEEDLESS_SKIP_PHRASES].sort()).toEqual(quoted(phrasesBlock).sort());
  });

  it("still calls a skip with no reason needless, as the runtime's rule does", () => {
    const rule = source.match(/export function isNeedlessCompactionSkip\([^)]*\)[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(rule, "the runtime's isNeedlessCompactionSkip is no longer found in compaction-status.ts").toContain("reason === undefined");
    expect(isNeedlessCompactionSkip(undefined)).toBe(true);
  });
});
