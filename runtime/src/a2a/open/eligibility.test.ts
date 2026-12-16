/**
 * Which agents may be opened to the public, through the REAL resolver on REAL
 * registrations.
 *
 * Nothing is stubbed: the config is written to a temp state dir, the canon's own
 * projection reads it, and the answer is the same one the tool policy and the
 * prompt builder get. A doubled resolver here would prove that this module
 * compares two strings, which is not the question.
 *
 * The case that bites is the UNREGISTERED id. The resolver answers `local` for
 * an id it has no registration for, deliberately, so a predicate written as
 * `!== "local"` would admit an agent whose registration momentarily failed to
 * parse. Every other case in this file exists to stop that predicate passing.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aOpenIneligibilityDetail, isA2aOpenEligible, resolveA2aOpenEligibility } from "./eligibility.js";

let env: A2aTestEnvironment;

function register(agents: Array<Record<string, unknown>>): void {
  env.writeAgentsConfig(agents);
  // The projection is cached on the config's mtime and size; dropping it makes
  // the next read unambiguous rather than dependent on filesystem timestamps.
  invalidateAgentLocalResourcePrincipalCache();
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-open-eligibility-");
});

afterEach(() => {
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

describe("who may be opened to anyone", () => {
  it("admits a jailed agent", () => {
    register([{ id: "shopbot", sandbox: { mode: "all" } }]);
    const answer = resolveA2aOpenEligibility("shopbot");
    expect(answer.eligible).toBe(true);
    expect(answer.principal).toBe("sandboxed");
  });

  it("refuses an agent with no sandbox block at all", () => {
    register([{ id: "main" }]);
    expect(isA2aOpenEligible("main")).toBe(false);
    expect(resolveA2aOpenEligibility("main").principal).toBe("local");
  });

  // THE ONE THAT BITES. `!== "local"` would admit this, because the resolver
  // answers `local` for an id it cannot find, which is what a config that
  // momentarily failed to parse looks like.
  it("refuses an id that is not registered here", () => {
    register([{ id: "shopbot", sandbox: { mode: "all" } }]);
    expect(isA2aOpenEligible("ghost")).toBe(false);
    expect(resolveA2aOpenEligibility("ghost").principal).toBe("local");
    expect(isA2aOpenEligible(undefined)).toBe(false);
    expect(isA2aOpenEligible("")).toBe(false);
  });

  it("refuses the three modes the canon reads as not sandboxed", () => {
    // `off`, `none` and `disabled` all mean an operator took the agent out of
    // the jail. The call-time tool gate treats only the literal `off` as
    // unjailed, so those two predicates disagree about `none` and `disabled`,
    // and they disagree in the safe direction: jailed by the gate, ineligible
    // here, so such an agent cannot be opened.
    for (const mode of ["off", "none", "disabled"]) {
      register([{ id: "shopbot", sandbox: { mode } }]);
      expect(isA2aOpenEligible("shopbot"), mode).toBe(false);
      expect(resolveA2aOpenEligibility("shopbot").principal, mode).toBe("local");
    }
  });

  it("refuses an agent that runs on another instance", () => {
    register([{ id: "remote-helper", runtime: { type: "a2a" }, sandbox: { mode: "all" } }]);
    const answer = resolveA2aOpenEligibility("remote-helper");
    expect(answer.eligible).toBe(false);
    // Execution kind first: an agent whose turns run elsewhere has no principal
    // here whatever its sandbox block says.
    expect(answer.principal).toBe("none");
    expect(a2aOpenIneligibilityDetail(answer.principal)).toContain("another instance");
  });

  it("follows an operator taking an agent out of the jail, with no restart", () => {
    // This is the whole reason the answer is asked per request rather than
    // stored on the row: the fact a column would record stops being true with
    // nothing to tell the row.
    register([{ id: "shopbot", sandbox: { mode: "all" } }]);
    expect(isA2aOpenEligible("shopbot")).toBe(true);
    register([{ id: "shopbot", sandbox: { mode: "off" } }]);
    expect(isA2aOpenEligible("shopbot")).toBe(false);
    register([{ id: "shopbot", sandbox: { mode: "all" } }]);
    expect(isA2aOpenEligible("shopbot")).toBe(true);
  });

  it("refuses an agent whose sandbox block omits mode", () => {
    register([{ id: "shopbot", sandbox: { backend: "ssh", ssh: { target: "oc-test@localhost:22" } } }]);
    const answer = resolveA2aOpenEligibility("shopbot");
    expect(answer.eligible).toBe(false);
    expect(answer.principal).toBe("local");
  });

  it("says why, in words an operator can act on", () => {
    expect(a2aOpenIneligibilityDetail("local")).toContain("sandboxed");
    expect(a2aOpenIneligibilityDetail("local")).toContain("set a sandbox mode on this agent to publish it");
    expect(a2aOpenIneligibilityDetail("none")).toContain("another instance");
  });
});
