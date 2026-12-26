import { afterEach, describe, expect, it } from "vitest";
import {
  clearProviderLimitResetsForTests,
  fillLimitResetCall,
  limitResetOutcomeReader,
  registerProviderLimitResets,
  type ProviderLimitResetCall,
} from "./provider-usage.limit-reset-support.js";
import type { ProviderLimitResetOutcome } from "./provider-usage.types.js";

const call: ProviderLimitResetCall = {
  method: "POST",
  url: "https://api.example.test/accounts/{accountId}/use",
  headers: () => ({ "User-Agent": "example" }),
  body: { program: "example", reset: "{resetId}" },
};

afterEach(() => clearProviderLimitResetsForTests());

describe("a declared limit reset request", () => {
  it("is filled with plain ids only", () => {
    registerProviderLimitResets("example", { calls: [call] });
    const fill = (ids: Record<string, string>) => fillLimitResetCall("example", call, { ids });
    expect(fill({ accountId: "a-1", resetId: "r_1" })).toEqual({
      method: "POST",
      url: "https://api.example.test/accounts/a-1/use",
      headers: { "User-Agent": "example" },
      body: JSON.stringify({ program: "example", reset: "r_1" }),
    });
    for (const bad of ["", "../x", "a/b", "a?b", "$TOKEN$", 'a"b']) {
      expect(() => fill({ accountId: bad, resetId: "r_1" })).toThrow(/id not allowed/u);
      expect(() => fill({ accountId: "a-1", resetId: bad })).toThrow(/id not allowed/u);
    }
    expect(() => fill({ accountId: "a-1" })).toThrow(/id not allowed/u);
  });

  it("is refused when its provider's plugin didn't declare that very one", () => {
    registerProviderLimitResets("example", { calls: [call] });
    const ids = { accountId: "a-1", resetId: "r_1" };
    expect(() => fillLimitResetCall("example", { ...call }, { ids })).toThrow(/not declared/u);
    expect(() => fillLimitResetCall("another", call, { ids })).toThrow(/not declared/u);
  });
});

describe("the outcome of a use", () => {
  it("is unknown for every answer that isn't clear, and not usable for a refusal before the request is taken", () => {
    const read = limitResetOutcomeReader("result", new Map<unknown, ProviderLimitResetOutcome>([["done", "used"]]));
    expect(read({ status: 200, body: { result: "done" } })).toBe("used");
    for (const status of [400, 404, 408, 409, 500, 502, 503, 504]) {
      expect(read({ status, body: { result: "done" } })).toBe("unknown");
    }
    for (const body of [undefined, null, "done", [], {}, { result: "new" }]) {
      expect(read({ status: 200, body })).toBe("unknown");
    }
    for (const status of [401, 403, 429]) {
      expect(read({ status, body: {} })).toBe("not_usable");
    }
  });
});
