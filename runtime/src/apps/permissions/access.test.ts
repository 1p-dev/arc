import { describe, expect, it } from "vitest";
import { isGatewayMethodClassified } from "../../gateway/method-scopes.js";
import type { AppConnectionMark } from "../app-credential.js";
import { APP_ACT_METHODS, appCannotRestoreBeforeAccount } from "./index.js";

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

describe("appCannotRestoreBeforeAccount", () => {
  const mark: AppConnectionMark = {
    source: "arc",
    name: "arc-live",
    scopeProjectId: "aaaaaaaa-0000-4000-8000-00000000000a",
    credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok: test mark, not a value
  };

  it("matches whether client.internal.app is present", () => {
    expect(appCannotRestoreBeforeAccount(undefined)).toBe(false);
    expect(appCannotRestoreBeforeAccount(null)).toBe(false);
    expect(appCannotRestoreBeforeAccount({})).toBe(false);
    expect(appCannotRestoreBeforeAccount({ internal: {} })).toBe(false);
    expect(appCannotRestoreBeforeAccount({ internal: { app: mark } })).toBe(true);
  });
});
