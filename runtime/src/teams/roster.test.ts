import { describe, expect, it } from "vitest";
import {
  MAX_TEAM_MEMBER_POSITION,
  applyMemberRemove,
  applyMemberSet,
  checkMemberInput,
  checkRoster,
  type RosterMember,
} from "./roster.js";
import { TEAM_LIMITS, type TeamMemberInput } from "./types.js";

function member(agentId: string, position = 0, role = "worker"): RosterMember {
  return { agentId, role, title: "", summary: "", description: "", position };
}

describe("a roster keeps one row an agent and a size limit, and nothing else", () => {
  it("managers and workers in any mix, or no manager at all, keep every rule", () => {
    expect(checkRoster([member("lead", 0, "manager"), member("a"), member("b", 2, "specialist")])).toBeNull();
    expect(checkRoster([member("a"), member("b")])).toBeNull();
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
    const roster = applyMemberSet([member("lead", 3)], { agentId: "a", title: "Legal reviewer" });
    expect(roster[1]).toEqual({ ...member("a", 4), title: "Legal reviewer" });
    const changed = applyMemberSet(roster, { agentId: "a", role: "specialist" });
    expect(changed[1]).toEqual({ ...member("a", 4, "specialist"), title: "Legal reviewer" });
  });

  it("removing a member leaves everyone else as they were", () => {
    const roster = [member("lead", 0, "manager"), member("a", 1), member("b", 2)];
    expect(applyMemberRemove(roster, "lead")).toEqual([member("a", 1), member("b", 2)]);
    expect(applyMemberRemove(roster, "nobody")).toBeNull();
  });
});

describe("a member's input is checked where it comes in", () => {
  it("keys the agent as rows do, and an empty role is the default", () => {
    expect(checkMemberInput({ agentId: " Scout ", role: "  " })).toEqual({
      ok: true,
      value: { agentId: "scout", role: "worker" },
    });
  });

  it("drops a reporting line an older page still sends: a team has none", () => {
    const fromOldPage = { agentId: "scout", reportsTo: "lead" } as TeamMemberInput;
    expect(checkMemberInput(fromOldPage)).toEqual({ ok: true, value: { agentId: "scout" } });
  });

  it.each([
    [{ agentId: "../etc" }, "team_agent_not_registered"],
    [{ agentId: "scout", role: "r".repeat(TEAM_LIMITS.role + 1) }, "team_text_invalid"],
    [{ agentId: "scout", position: -1 }, "team_text_invalid"],
    [{ agentId: "scout", position: 1.5 }, "team_text_invalid"],
    [{ agentId: "scout", position: MAX_TEAM_MEMBER_POSITION + 1 }, "team_text_invalid"],
  ])("%j is refused with %s", (input, code) => {
    expect(checkMemberInput(input)).toMatchObject({ ok: false, code });
  });
});
