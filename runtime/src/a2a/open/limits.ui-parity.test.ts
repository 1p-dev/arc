// The words an operator reads about a public link have two implementations
// with no import path between them: `limits.ts`, which the operator notice and
// the agent's tool answer are built from, and `ui/src/lib/a2a-open.ts`, which
// the Connections page is built from.
//
// Drift here is not cosmetic. The ruling of 2026-09-20 makes every business
// limit the operator's choice, so these sentences ARE the disclosure: a page
// that said "no daily turn allowance" where the notice said something else
// would leave an operator holding two different accounts of what they just put
// in front of the public.
//
// Shaped after `../contract.ui-parity.test.ts`, including the computed path:
// the runtime's type-check must not follow an import out of the package
// (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { A2A_OPEN_ADMISSION_DENIAL_REASONS } from "./admission.js";
import {
  describeA2aOpenAlwaysOnGuards,
  describeA2aOpenBusinessLimits,
  isA2aOpenLimitSet,
} from "./limits.js";
import { A2A_OPEN_BUSINESS_LIMITS, A2A_OPEN_DEFAULT_CAPS, type A2aOpenCaps } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "..", "ui", "src", "lib");

type UiOpen = {
  A2A_OPEN_BUSINESS_LIMITS: readonly string[];
  isA2aOpenLimitSet: (limit: number | null | undefined) => boolean;
  describeA2aOpenBusinessLimits: (caps: A2aOpenCaps) => { on: string[]; off: string[] };
  describeA2aOpenAlwaysOnGuards: (caps: A2aOpenCaps) => string;
  a2aOpenDenialSentence: (reason: string | undefined) => string | null;
};

let ui: UiOpen;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-open.ts"))) as UiOpen;
});

/**
 * Four cap sets: none chosen, all three chosen, and each half of the mixed
 * case.
 *
 * The mixed ones matter more than the extremes. A copy that reversed the two
 * lists, or that dropped a key from one of them, still agrees on "all" and on
 * "none" and disagrees on everything a real operator produces.
 */
const NOTHING_CHOSEN: A2aOpenCaps = { ...A2A_OPEN_DEFAULT_CAPS };
const ALL_CHOSEN: A2aOpenCaps = {
  ...A2A_OPEN_DEFAULT_CAPS,
  turnsPerConversation: 20,
  dailyAllowance: 100,
  retentionDays: 30,
};
const ALLOWANCE_ONLY: A2aOpenCaps = { ...A2A_OPEN_DEFAULT_CAPS, dailyAllowance: 500 };
const RETENTION_ONLY: A2aOpenCaps = { ...A2A_OPEN_DEFAULT_CAPS, retentionDays: 7 };

const CAP_SETS: Array<[string, A2aOpenCaps]> = [
  ["nothing chosen", NOTHING_CHOSEN],
  ["all three chosen", ALL_CHOSEN],
  ["a daily allowance and nothing else", ALLOWANCE_ONLY],
  ["a retention window and nothing else", RETENTION_ONLY],
];

describe("the public-link vocabulary and the UI copy agree", () => {
  it("loads the UI module (control: the parity check has something to compare)", () => {
    expect(typeof ui.describeA2aOpenBusinessLimits).toBe("function");
    expect(ui.A2A_OPEN_BUSINESS_LIMITS.length).toBeGreaterThan(0);
  });

  it("names the same three business limits, in the same order", () => {
    expect([...ui.A2A_OPEN_BUSINESS_LIMITS]).toEqual([...A2A_OPEN_BUSINESS_LIMITS]);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["zero", 0],
    ["a number", 20],
  ])("agrees that %s is or is not a limit", (_label, value) => {
    expect(ui.isA2aOpenLimitSet(value)).toBe(isA2aOpenLimitSet(value));
  });

  it.each(CAP_SETS)("says the same thing about %s", (_label, caps) => {
    expect(ui.describeA2aOpenBusinessLimits(caps)).toEqual(describeA2aOpenBusinessLimits(caps));
  });

  it.each(CAP_SETS)("says the same thing about the always-on guards for %s", (_label, caps) => {
    expect(ui.describeA2aOpenAlwaysOnGuards(caps)).toBe(describeA2aOpenAlwaysOnGuards(caps));
  });

  it("carries the retention sentence an operator has to read before they open", () => {
    // Spelled out rather than compared, because this is the one line the page
    // is REQUIRED to show before any click: with no retention window a
    // stranger's chat stays until somebody deletes it, and that is a posture
    // the operator is choosing rather than a default they inherited.
    expect(describeA2aOpenBusinessLimits(NOTHING_CHOSEN).off).toContain(
      "visitors' chats are kept until you delete them",
    );
    expect(ui.describeA2aOpenBusinessLimits(NOTHING_CHOSEN).off).toContain(
      "visitors' chats are kept until you delete them",
    );
  });

  it("has a sentence for every reason a visitor can be turned away", () => {
    // The visitor is told one token whatever happened; the operator may know
    // which it was, because the count means nothing without it. A new denial
    // reason that nobody worded would show an operator a raw token.
    for (const reason of A2A_OPEN_ADMISSION_DENIAL_REASONS) {
      const sentence = ui.a2aOpenDenialSentence(reason);
      expect(sentence, reason).toBeTruthy();
      expect(sentence, reason).not.toBe(reason);
    }
  });
});
