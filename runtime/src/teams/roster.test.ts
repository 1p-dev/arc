import { describe, expect, it } from "vitest";
import {
  MAX_TEAM_MEMBER_POSITION,
  applyMemberRemove,
  applyMemberSet,
  checkMemberInput,
  checkRoster,
  type RosterMember,
} from "./roster.js";
import { TEAM_LIMITS } from "./types.js";

function member(agentId: string, reportsTo: string | null = null, position = 0): RosterMember {
  return { agentId, role: "worker", title: "", summary: "", description: "", reportsTo, position };
}

describe("reportsTo names another member of the same team and closes no loop", () => {
  it("a chart with a manager and two reports keeps every rule", () => {
    expect(checkRoster([member("lead"), member("a", "lead"), member("b", "lead")])).toBeNull();
  });

  it("a member cannot report to itself", () => {
    expect(checkRoster([member("a", "a")])).toMatchObject({ ok: false, code: "team_reports_to_invalid" });
  });

  it("a member cannot report to an agent that is not in the team", () => {
    const refused = checkRoster([member("a", "outsider")]);
    expect(refused).toMatchObject({ ok: false, code: "team_reports_to_invalid" });
    expect(refused?.message).toContain("outsider");
  });

  it.each([
    ["two members", [member("a", "b"), member("b", "a")], "a → b → a"],
    ["three members", [member("a", "b"), member("b", "c"), member("c", "a")], "a → b → c → a"],
  ])("a loop of %s is refused with a sentence that says a loop cannot be drawn", (_label, roster, chain) => {
    const refused = checkRoster(roster);
    expect(refused).toMatchObject({ ok: false, code: "team_reports_to_loop" });
    expect(refused?.message).toContain(chain);
    expect(refused?.message).toMatch(/loop cannot be drawn/);
  });

  it("a chain that ends at nobody is not a loop, however long", () => {
    const chain = Array.from({ length: TEAM_LIMITS.members }, (_, i) => member(`m${i}`, i === 0 ? null : `m${i - 1}`));
    expect(checkRoster(chain)).toBeNull();
  });

  it("an agent is in a team once", () => {
    expect(checkRoster([member("a"), member("a")])).toMatchObject({ ok: false, code: "team_member_duplicate" });
  });

  it(`a team has at most ${TEAM_LIMITS.members} members`, () => {
    const full = Array.from({ length: TEAM_LIMITS.members }, (_, i) => member(`m${i}`));
    expect(checkRoster(full)).toBeNull();
    expect(checkRoster([...full, member("one-more")])).toMatchObject({ ok: false, code: "team_too_many_members" });
  });
});

describe("setting and removing one member", () => {
  it("a new member gets the defaults and goes last; an existing one changes only the fields given", () => {
    const roster = applyMemberSet([member("lead", null, 3)], { agentId: "a", title: "Legal reviewer" });
    expect(roster[1]).toEqual({ ...member("a", null, 4), title: "Legal reviewer" });
    const changed = applyMemberSet(roster, { agentId: "a", role: "specialist", reportsTo: "lead" });
    expect(changed[1]).toEqual({ ...member("a", "lead", 4), role: "specialist", title: "Legal reviewer" });
    expect(applyMemberSet(changed, { agentId: "a", reportsTo: null })[1]?.reportsTo).toBeNull();
  });

  it("removing a member clears reportsTo on those who reported to it", () => {
    const roster = [member("lead"), member("a", "lead"), member("b", "a")];
    expect(applyMemberRemove(roster, "lead")).toEqual([member("a"), member("b", "a")]);
    expect(applyMemberRemove(roster, "nobody")).toBeNull();
  });
});

describe("a member's input is checked where it comes in", () => {
  it("keys the agent and reportsTo as rows do, and an empty role is the default", () => {
    expect(checkMemberInput({ agentId: " Scout ", reportsTo: "Lead", role: "  " })).toEqual({
      ok: true,
      value: { agentId: "scout", reportsTo: "lead", role: "worker" },
    });
    expect(checkMemberInput({ agentId: "scout", reportsTo: "" })).toEqual({
      ok: true,
      value: { agentId: "scout", reportsTo: null },
    });
  });

  it.each([
    [{ agentId: "../etc" }, "team_agent_not_registered"],
    [{ agentId: "scout", reportsTo: "not an id" }, "team_reports_to_invalid"],
    [{ agentId: "scout", role: "r".repeat(TEAM_LIMITS.role + 1) }, "team_text_invalid"],
    [{ agentId: "scout", position: -1 }, "team_text_invalid"],
    [{ agentId: "scout", position: 1.5 }, "team_text_invalid"],
    [{ agentId: "scout", position: MAX_TEAM_MEMBER_POSITION + 1 }, "team_text_invalid"],
  ])("%j is refused with %s", (input, code) => {
    expect(checkMemberInput(input)).toMatchObject({ ok: false, code });
  });
});
