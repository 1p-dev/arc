import { describe, expect, it } from "vitest";
import { fuzzyMatch } from "@/lib/fuzzy-match";

/**
 * The shared list filter (Agents, Skills, Activity, the Admin search): partial
 * words, plurals, any word order and small typos. A caller that ranks words as
 * typed first can turn the typos off.
 */
describe("fuzzyMatch", () => {
  it("matches partial words, plurals and words in any order", () => {
    expect(fuzzyMatch("acc", ["Accounts"])).toBe(true);
    expect(fuzzyMatch("passwords", ["Encrypted keys and password notes"])).toBe(true);
    expect(fuzzyMatch("models voice", ["Voice Models"])).toBe(true);
    expect(fuzzyMatch("voice billing", ["Voice Models"])).toBe(false);
  });

  it("forgives a missing letter and two letters swapped", () => {
    expect(fuzzyMatch("acount", ["Accounts"])).toBe(true);
    expect(fuzzyMatch("vioce", ["Voice Models"])).toBe(true);
    expect(fuzzyMatch("mahcine", ["Live machine health"])).toBe(true);
    expect(fuzzyMatch("vxyce", ["Voice Models"])).toBe(false);
  });

  it("matches only as typed when typos are turned off", () => {
    expect(fuzzyMatch("acount", ["Accounts"], { typos: false })).toBe(false);
    expect(fuzzyMatch("vioce", ["Voice Models"], { typos: false })).toBe(false);
    expect(fuzzyMatch("accounts", ["Account"], { typos: false })).toBe(true);
    expect(fuzzyMatch("acc", ["Accounts"], { typos: false })).toBe(true);
  });
});
