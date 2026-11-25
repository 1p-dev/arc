import { describe, expect, it } from "vitest";
import { validateRequestFrame } from "./index.js";

/**
 * An app's host page stamps the project it holds on each request frame (`project`, beside `method` and `params`):
 * an optional, non-empty string, and nothing else is added to a request frame.
 */

describe("a request frame's project stamp", () => {
  const base = { type: "req", id: "1", method: "chat.history", params: { sessionKey: "agent:main:main" } };

  it("is optional, so every existing frame is still valid", () => {
    expect(validateRequestFrame(base)).toBe(true);
    expect(validateRequestFrame({ ...base, project: "aaaaaaaa-0000-4000-8000-00000000000a" })).toBe(true);
  });

  it("is a non-empty string and nothing else", () => {
    for (const project of ["", null, 7, true, {}, []]) {
      expect(validateRequestFrame({ ...base, project }), JSON.stringify(project)).toBe(false);
    }
  });

  it("is the only field a request frame gained: any other extra field is still refused", () => {
    expect(validateRequestFrame({ ...base, scope: "p" })).toBe(false);
    expect(validateRequestFrame({ ...base, projectId: "p" })).toBe(false);
  });
});
