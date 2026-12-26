import { describe, expect, it } from "vitest";
import { poolHarnessNotAllowed } from "./pool-not-allowed.js";

describe("a pool that doesn't allow a harness", () => {
  it("names the harnesses as the pages do, Arc among them", () => {
    expect(poolHarnessNotAllowed("Shop", "arc", ["claude"])).toBe(
      'Account pool "Shop" does not allow Arc (it allows Claude Code).',
    );
    expect(poolHarnessNotAllowed("Shop", "antigravity", ["arc", "claude", "codex"])).toBe(
      'Account pool "Shop" does not allow Antigravity CLI (it allows Arc, Claude Code and Codex).',
    );
  });
});
