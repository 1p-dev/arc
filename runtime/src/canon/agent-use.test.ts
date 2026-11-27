import { describe, expect, it } from "vitest";
import { CATALOGUE_AGENT_USE_DEFAULTS } from "../catalog/catalogue-format.js";
import { AGENT_USE_DEFAULT, AGENT_USE_DEFAULTS, parseAgentUseSetting, resolveAgentUse } from "./agent-use.js";

const AT = "2026-11-27T10:00:00.000Z";

describe("an account's agent-use switch (A-1127-11)", () => {
  it("missing means the provider's default, and on when its source says nothing", () => {
    expect(resolveAgentUse({ provider: { default: "off" } })).toEqual({ allowed: false, default: "off" });
    expect(resolveAgentUse({ provider: { default: "on" } })).toEqual({ allowed: true, default: "on" });
    expect(resolveAgentUse({})).toEqual({ allowed: true, default: "on" });
    expect(AGENT_USE_DEFAULT).toBe("on");
  });

  it("a setting somebody made wins over the default, either way", () => {
    const on = { allowed: true, by: "operator", at: AT };
    const off = { allowed: false, by: "operator", at: AT };
    expect(resolveAgentUse({ provider: { default: "off" }, setting: on })).toEqual({
      allowed: true,
      default: "off",
      setting: on,
    });
    expect(resolveAgentUse({ setting: off })).toEqual({ allowed: false, default: "on", setting: off });
  });

  it("carries the provider's note, and its links only with a note", () => {
    const noteLinks = { label: "Answers", urls: ["https://example.com/1"] };
    expect(resolveAgentUse({ provider: { default: "off", note: "A note.", noteLinks } })).toEqual({
      allowed: false,
      default: "off",
      note: "A note.",
      noteLinks,
    });
    expect(resolveAgentUse({ provider: { noteLinks } })).toEqual({ allowed: true, default: "on" });
  });

  it("a malformed stored setting reads as none", () => {
    expect(parseAgentUseSetting({ allowed: "yes", by: "operator", at: AT })).toBeUndefined();
    expect(parseAgentUseSetting({ allowed: true, by: " ", at: AT })).toBeUndefined();
    expect(parseAgentUseSetting({ allowed: true, by: "operator", at: "not a date" })).toBeUndefined();
    expect(parseAgentUseSetting([true])).toBeUndefined();
    expect(parseAgentUseSetting({ allowed: true, by: "operator", at: AT })).toEqual({
      allowed: true,
      by: "operator",
      at: AT,
    });
  });

  it("the catalogue's values are the canon's", () => {
    expect([...CATALOGUE_AGENT_USE_DEFAULTS]).toEqual([...AGENT_USE_DEFAULTS]);
  });
});
