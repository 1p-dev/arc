import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The driver quality floor is policy an agent follows literally when an
 * operator asks for a routing write. Until issue #741 it required BOTH
 * `recommended: true` and `agentic: "native"` on every entry of an autonomous
 * chain, which declined a connected, eligible, native-agentic model purely
 * because its provider's `recommended` flag still sat on an older row.
 * `recommended` is the provider's default pick and a tie-break, never a gate.
 */
const configRoutingSkill = readFileSync(
  join(__dirname, "../../runtime/assets/skill-data/config-routing/SKILL.md"),
  "utf-8",
);

describe("config-routing driver quality floor", () => {
  it("states the floor as native-agentic, connected and routing-eligible", () => {
    expect(configRoutingSkill).toContain("### Driver quality floor");
    expect(configRoutingSkill).toContain(
      'Only use live catalogue rows that are connected (or subscription-served), graded `agentic: "native"`, and eligible for automatic routing (`automaticRouting.status: "eligible"`)',
    );
  });

  it("says a non-recommended native-agentic model may drive autonomous work", () => {
    expect(configRoutingSkill).toContain("`recommended` is not part of this floor.");
    expect(configRoutingSkill).toContain(
      'An operator-approved model that is connected, eligible, and `agentic: "native"` may drive autonomous work when it is not `recommended`.',
    );
  });

  it("describes recommended as the provider default and a tie-break, not a quality grade", () => {
    expect(configRoutingSkill).toContain("it is not a quality grade");
    expect(configRoutingSkill).toContain("it breaks a tie between models that already qualify");
  });

  it("no longer requires recommended anywhere it gated an autonomous chain", () => {
    expect(configRoutingSkill).not.toContain('both `recommended: true` and `agentic: "native"`');
    expect(configRoutingSkill).not.toContain("not both recommended and native-agentic");
    expect(configRoutingSkill).not.toContain("recommended native-agentic");
    expect(configRoutingSkill).not.toContain("Non-recommended");
    expect(configRoutingSkill).not.toContain("non-recommended");
  });

  it("keeps the capability gate that still excludes weak and specialist models", () => {
    expect(configRoutingSkill).toContain(
      'Small-tier models, anything `agentic: "limited"` or `unsupported`, and specialist-only models belong only on deliberate bounded lanes',
    );
    expect(configRoutingSkill).toContain("This is a hard quality floor");
  });

  it("drops the recommended requirement from the Engram capability floor", () => {
    expect(configRoutingSkill).toContain(
      "Every model in its chain must be native-agentic, eligible for automatic routing, and at least comparable in capability to Claude Sonnet 5.",
    );
  });
});
