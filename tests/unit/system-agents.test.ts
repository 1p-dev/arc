// Tests for the system-agent policy primitive.
//
// It is nineteen lines, and every one of them is a contract. The id list is
// what boot repairs the reserved System tag on, so adding or dropping an entry
// silently changes which agents self-heal; the two predicates disagree about
// case on purpose, because a tag is operator-typed and an id is not.

import { describe, expect, it } from "vitest";
import {
  ENGRAM_AGENT_ID,
  isRequiredSystemAgentId,
  isSystemAgentTag,
  PASSTHROUGH_AGENT_ID,
  REQUIRED_SYSTEM_AGENT_IDS,
  SYSTEM_AGENT_TAG,
} from "../../plugin/src/system-agent-policy.js";

describe("the reserved tag and ids", () => {
  it("names the System tag exactly as it is written to agent records", () => {
    expect(SYSTEM_AGENT_TAG).toBe("System");
  });

  it("lists the built-in agents whose System tag is repaired on every boot", () => {
    // Pinned as a set with its order, because the list is the repair sweep's
    // input: an entry dropped here stops that agent healing, and an entry added
    // makes boot start writing a tag onto an agent that never had one.
    expect([...REQUIRED_SYSTEM_AGENT_IDS]).toEqual([
      "passthrough",
      "flowdown-compiler",
      "engram",
      "coordinator",
    ]);
  });

  it("exports the two ids other modules name directly", () => {
    expect(PASSTHROUGH_AGENT_ID).toBe("passthrough");
    expect(ENGRAM_AGENT_ID).toBe("engram");
    expect(REQUIRED_SYSTEM_AGENT_IDS).toContain(PASSTHROUGH_AGENT_ID);
    expect(REQUIRED_SYSTEM_AGENT_IDS).toContain(ENGRAM_AGENT_ID);
  });
});

describe("isSystemAgentTag", () => {
  it("accepts the tag however an operator typed it", () => {
    for (const tag of ["System", "system", "SYSTEM", "SyStEm", "  System  ", "\tsystem\n"]) {
      expect(isSystemAgentTag(tag)).toBe(true);
    }
  });

  it("rejects anything that is not the tag", () => {
    for (const tag of ["", "   ", "Systems", "sys", "System tag", "Sys-tem", "not-system"]) {
      expect(isSystemAgentTag(tag)).toBe(false);
    }
  });

  it("matches on the trimmed value only, not on a tag that merely contains it", () => {
    expect(isSystemAgentTag("System ")).toBe(true);
    expect(isSystemAgentTag("Sys tem")).toBe(false);
    expect(isSystemAgentTag("System,Internal")).toBe(false);
  });
});

describe("isRequiredSystemAgentId", () => {
  it("accepts every id in the list", () => {
    for (const id of REQUIRED_SYSTEM_AGENT_IDS) {
      expect(isRequiredSystemAgentId(id)).toBe(true);
    }
  });

  it("rejects an ordinary agent", () => {
    for (const id of ["main", "jake", "iris", "", "engram-2", "coordinators"]) {
      expect(isRequiredSystemAgentId(id)).toBe(false);
    }
  });

  it("is exact, unlike the tag check: ids are not normalised", () => {
    // Deliberate asymmetry. A tag is typed by an operator, an id is a key, and
    // an id that only matches when lowercased would let "Engram" claim the
    // built-in agent's protections.
    expect(isRequiredSystemAgentId("Engram")).toBe(false);
    expect(isRequiredSystemAgentId(" engram")).toBe(false);
    expect(isRequiredSystemAgentId("engram ")).toBe(false);
  });
});
