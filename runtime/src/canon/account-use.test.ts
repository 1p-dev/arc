import { describe, expect, it } from "vitest";
import { CATALOGUE_AGENT_USE_DEFAULTS } from "../catalog/catalogue-format.js";
import {
  ACCOUNT_USE_DEFAULTS,
  ACCOUNT_USE_SWITCHES,
  ACCOUNT_USE_STORE_KEY_LIST,
  accountUseCheckedLine,
  accountUseOnNeedsConfirm,
  parseAccountUseSetting,
  resolveAccountUse,
} from "./account-use.js";
import { parseAgentUseSetting, resolveAgentUse } from "./agent-use.js";

// The account-use switches (Use in Arc, T-1206): a setting wins, else the provider's default, else on.

const SET = { allowed: true, by: "operator", at: "2026-12-06T17:00:00.000Z" };

describe("resolveAccountUse", () => {
  it("is on when nothing says otherwise, for every switch", () => {
    for (const kind of ACCOUNT_USE_SWITCHES) {
      expect(resolveAccountUse(kind, {})).toEqual({ allowed: true, default: "on" });
    }
  });

  it("takes the provider's off, with its warning, links and date", () => {
    const state = resolveAccountUse("arc", {
      provider: {
        default: "off",
        warning: "Terms limit other apps.",
        warningLinks: { label: "Terms", urls: ["https://example.com/terms"] },
        checkedAt: "2026-12",
      },
    });
    expect(state).toEqual({
      allowed: false,
      default: "off",
      warning: "Terms limit other apps.",
      warningLinks: { label: "Terms", urls: ["https://example.com/terms"] },
      checkedAt: "2026-12",
    });
    expect(accountUseOnNeedsConfirm(state)).toBe(true);
  });

  it("a setting wins over the default, both ways", () => {
    expect(resolveAccountUse("arc", { setting: SET, provider: { default: "off" } }).allowed).toBe(true);
    expect(resolveAccountUse("others", { setting: { ...SET, allowed: false } }).allowed).toBe(false);
  });

  it("links go only with the text they follow", () => {
    const state = resolveAccountUse("arc", { provider: { warningLinks: { label: "x", urls: ["https://e.com"] } } });
    expect(state.warningLinks).toBeUndefined();
    expect(accountUseOnNeedsConfirm(state)).toBe(false);
  });

  it("turning on asks only for an off default with a warning", () => {
    expect(accountUseOnNeedsConfirm({ default: "on", warning: "w" })).toBe(false);
    expect(accountUseOnNeedsConfirm({ default: "off" })).toBe(false);
  });
});

describe("the agent-use names are the agents switch", () => {
  it("resolve alike", () => {
    const provider = { default: "off" as const, note: "n" };
    expect(resolveAgentUse({ provider })).toEqual(resolveAccountUse("agents", { provider }));
    expect(resolveAgentUse({ setting: SET })).toEqual(resolveAccountUse("agents", { setting: SET }));
    expect(parseAgentUseSetting).toBe(parseAccountUseSetting);
  });

  it("the catalogue's defaults are the canon's", () => {
    expect([...CATALOGUE_AGENT_USE_DEFAULTS]).toEqual([...ACCOUNT_USE_DEFAULTS]);
  });
});

describe("stored settings", () => {
  it("malformed ones read as unset", () => {
    expect(parseAccountUseSetting({ allowed: "yes", by: "operator", at: SET.at })).toBeUndefined();
    expect(parseAccountUseSetting({ allowed: true, by: " ", at: SET.at })).toBeUndefined();
    expect(parseAccountUseSetting({ allowed: true, by: "operator", at: "not a date" })).toBeUndefined();
    expect(parseAccountUseSetting(SET)).toEqual(SET);
  });

  it("each switch has its own store map", () => {
    expect(ACCOUNT_USE_STORE_KEY_LIST).toEqual(["arcUse", "agentUse", "unattendedUse", "othersUse"]);
  });
});

describe("accountUseCheckedLine", () => {
  it("names the month", () => {
    expect(accountUseCheckedLine("2026-12")).toBe("Last checked: December 2026");
    expect(accountUseCheckedLine("2026-13")).toBeUndefined();
    expect(accountUseCheckedLine(undefined)).toBeUndefined();
  });
});
