import { describe, expect, it } from "vitest";
import { parseChatSessionOverrides } from "../gateway/server-methods/chat-append/session-overrides.js";
import { MAX_START_SKILLS, pinStartSkills, readStartSkills } from "./start-skills.js";

describe("readStartSkills: the skills a new chat starts with are skill names, checked at the boundary", () => {
  it("reads nothing as nothing", () => {
    expect(readStartSkills(undefined)).toEqual({ ok: true });
    expect(readStartSkills(null)).toEqual({ ok: true });
    expect(readStartSkills([])).toEqual({ ok: true });
  });

  it("keeps names in order, trimmed and without repeats", () => {
    expect(readStartSkills([" decision-provider-setup ", "judge-router", "decision-provider-setup"])).toEqual({
      ok: true,
      value: ["decision-provider-setup", "judge-router"],
    });
  });

  it.each([
    ["a parent path", "../secrets"],
    ["a nested path", "skills/judge-router"],
    ["an absolute path", "/etc/passwd"],
    ["a backslash path", "..\\secrets"],
    ["a NUL", "judge\u0000router"],
    ["the parent name", ".."],
    ["the current name", "."],
    ["an empty name", "   "],
  ])("refuses %s", (_label, name) => {
    expect(readStartSkills([name])).toEqual({ ok: false, message: expect.stringContaining("skill names") });
  });

  it("refuses a non-array and a non-string entry", () => {
    expect(readStartSkills("decision-provider-setup").ok).toBe(false);
    expect(readStartSkills([42]).ok).toBe(false);
  });

  it(`refuses more than ${MAX_START_SKILLS} skills`, () => {
    const names = Array.from({ length: MAX_START_SKILLS + 1 }, (_, index) => `skill-${index}`);
    expect(readStartSkills(names)).toEqual({ ok: false, message: expect.stringContaining(`${MAX_START_SKILLS}`) });
  });
});

describe("pinStartSkills", () => {
  it("adds after what the session already holds, without repeats", () => {
    expect(pinStartSkills(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
    expect(pinStartSkills(undefined, ["c"])).toEqual(["c"]);
  });
});

describe("chat.appendMessage sessionOverrides carry skills through the same reader", () => {
  it("accepts skills beside the mode keys", () => {
    expect(parseChatSessionOverrides({ fastMode: true, skills: ["decision-provider-setup"] })).toEqual({
      ok: true,
      value: { fastMode: true, skills: ["decision-provider-setup"] },
    });
  });

  it("refuses a skill that is a path", () => {
    expect(parseChatSessionOverrides({ skills: ["../secrets"] })).toEqual({
      ok: false,
      message: expect.stringContaining("skill names"),
    });
  });
});
