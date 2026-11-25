import { describe, expect, it } from "vitest";
import { isGatewayMethodClassified } from "../../gateway/method-scopes.js";
import { APP_ACT_METHODS } from "./index.js";

/**
 * The methods that start agent work (`APP_ACT_METHODS`) are the ones layer 3's access levels will gate. A name that
 * is not a classified gateway method would gate nothing: a typo, or a method renamed since, would leave the real one
 * counted as write.
 */
describe("an app's act methods", () => {
  it("names only classified gateway methods", () => {
    expect(APP_ACT_METHODS.size).toBeGreaterThan(0);
    expect([...APP_ACT_METHODS].filter((method) => !isGatewayMethodClassified(method))).toEqual([]);
  });

  it("counts sending to a session as act", () => {
    for (const method of ["sessions.send", "chat.send", "agent", "chat.appendMessage"]) {
      expect(APP_ACT_METHODS.has(method), method).toBe(true);
    }
  });
});
