/**
 * The routing tool's two chain-entry helpers, both deterministic: a chain the
 * agent wrote is normalised through the canon grammar before it is stored, and
 * an entry whose level the model cannot express is named with what it will run
 * at. Fake-provider ids (router-testing: never a curated id); the fake provider
 * is uncurated, so its levels are the base list, which has no xhigh.
 */
import { describe, expect, it } from "vitest";
import { normalizeChainEntries } from "./routing-chain-entries.js";
import { chainEffortWarnings } from "./routing.js";

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";

describe("normalizeChainEntries", () => {
  it("writes each entry the way the editor does", () => {
    expect(normalizeChainEntries([` ${A} [ HIGH ] `, `${B}[default]`, `${B}[]`, A])).toEqual([`${A}[high]`, B, B, A]);
  });

  it("drops empties and keeps a bad token for the write boundary to refuse", () => {
    expect(normalizeChainEntries(["", null, `${A}[loud]`])).toEqual([`${A}[loud]`]);
  });

  // A chain arrives as JSON from a tool call, so an entry can be any shape. The
  // ones nobody wrote as text stay in the chain as a readable token: a shorter
  // chain coming back would read as a write that had succeeded.
  it("renders a non-string entry rather than dropping it", () => {
    expect(normalizeChainEntries([{ model: A }, [A], 7, true, undefined, A])).toEqual([
      '{"model":"player-one-dev-fake/echo-32k"}',
      '["player-one-dev-fake/echo-32k"]',
      "7",
      "true",
      A,
    ]);
  });
});

describe("chainEffortWarnings", () => {
  it("says nothing for entries without a level or with a level the model has", () => {
    expect(chainEffortWarnings([A, `${B}[low]`, `${A}[off]`])).toEqual([]);
  });

  it("names the entry, its levels and what it will run at when the level is out of reach", () => {
    const warnings = chainEffortWarnings([`${A}[xhigh]`, B]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(A);
    expect(warnings[0]).toContain("'xhigh'");
    expect(warnings[0]).toMatch(/it will run at '(high|medium|low|minimal|off)'/);
  });

  it("strips @profileId before checking effort support on @profile[level] entries", () => {
    const profileA8 = "player-one-dev-fake:via:cliproxy:a8";
    const warnings = chainEffortWarnings([`${A}@${profileA8}[xhigh]`, `${B}@${profileA8}[high]`]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${A}@${profileA8}`);
    expect(warnings[0]).toContain("'xhigh'");
  });
});
