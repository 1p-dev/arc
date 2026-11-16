// The UI cannot import runtime code, so the compaction tab copies the writer's four ranges and the three
// built-in defaults a form starts from (`compaction-limits.ts`). This fails when either side moves, so a
// range the writer widens or a default it changes is never left behind in the tab.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  IDLE_PERCENT_RANGE,
  STARTING_IDLE_PERCENT,
  STARTING_SUMMARY_TOKENS,
  STARTING_TRIGGER_PERCENT,
  SUMMARY_PERCENT_RANGE,
  SUMMARY_TOKENS_RANGE,
  TRIGGER_PERCENT_RANGE,
} from "@/components/chat-settings/compaction/compaction-limits";

const source = readFileSync(
  path.resolve(__dirname, "../../../runtime/src/config/compaction-settings.ts"),
  "utf8",
);

const whole = (text: string) => Number(text.replaceAll("_", ""));

function runtimeRange(name: string): { min: number; max: number } {
  const match = new RegExp(`export const ${name}: IntegerRange = \\{ min: ([\\d_]+), max: ([\\d_]+) \\}`).exec(source);
  if (!match) throw new Error(`${name} is not declared as { min, max } in the runtime's compaction-settings.ts`);
  return { min: whole(match[1]), max: whole(match[2]) };
}

function runtimeNumber(pattern: RegExp, label: string): number {
  const match = pattern.exec(source);
  if (!match) throw new Error(`${label} is not declared as the UI expects in the runtime's compaction-settings.ts`);
  return whole(match[1]);
}

describe("the compaction tab's copies of the writer's limits", () => {
  it.each([
    ["COMPACTION_TRIGGER_PERCENT_RANGE", TRIGGER_PERCENT_RANGE],
    ["COMPACTION_SUMMARY_PERCENT_RANGE", SUMMARY_PERCENT_RANGE],
    ["COMPACTION_SUMMARY_TOKENS_RANGE", SUMMARY_TOKENS_RANGE],
    ["COMPACTION_IDLE_PERCENT_RANGE", IDLE_PERCENT_RANGE],
  ])("%s is the range the tab checks against", (name, copy) => {
    expect(copy).toEqual(runtimeRange(name));
  });

  it("starts a form from the built-in defaults", () => {
    expect(STARTING_TRIGGER_PERCENT).toBe(
      runtimeNumber(/DEFAULT_COMPACTION_TRIGGER: CompactionTriggerSetting = \{ percent: ([\d_]+) \}/, "the default trigger"),
    );
    expect(STARTING_SUMMARY_TOKENS).toBe(
      runtimeNumber(/DEFAULT_COMPACTION_SUMMARY_TOKENS = ([\d_]+)/, "the default summary size"),
    );
    expect(STARTING_IDLE_PERCENT).toBe(
      runtimeNumber(/DEFAULT_COMPACTION_IDLE_PERCENT = ([\d_]+)/, "the default idle percentage"),
    );
  });
});
