import { describe, expect, it } from "vitest";
import { extractToolErrorContext } from "../pi-embedded-subscribe.tools.js";
import { errorResult } from "./common.js";
import { classifyToolError } from "./tool-error-context.js";

describe("classifyToolError", () => {
  const cases: Array<[string, string | undefined]> = [
    ['Channel "email" is not loaded on this instance.', "missing"],
    ["Tool foo not found", "missing"],
    ['Channel "slack" does not support the "delete" action.', "unsupported"],
    // the misleading message still classifies to the RIGHT kind (it mentions the action)
    ["Channel email is unavailable for message actions (plugin not loaded).", "unsupported"],
    ["task_spawn_worker is not available to this agent (tool policy).", "policy"],
    ["rate limit exceeded, try again later", "transient"],
    ["Gmail auth failed: no credentials found", "config"],
    ["web_search is disabled in config.", "config"],
    [
      "web_search has no provider available (configure a web-search provider or API key).",
      "config",
    ],
    ["something totally generic happened", undefined],
    ["", undefined],
  ];
  for (const [msg, kind] of cases) {
    it(`classifies ${JSON.stringify(msg).slice(0, 44)} -> ${kind}`, () => {
      expect(classifyToolError(msg)?.kind).toBe(kind);
    });
  }

  it("marks transient failures retriable", () => {
    expect(classifyToolError("connection reset by peer")).toEqual({
      kind: "transient",
      retriable: true,
    });
  });

  it("returns undefined for an absent message", () => {
    expect(classifyToolError(undefined)).toBeUndefined();
  });
});

describe("errorResult + extractToolErrorContext", () => {
  it("carries an explicit kind/remedy on the result and reads it back", () => {
    const res = errorResult({
      message: "no list action here",
      kind: "unsupported",
      remedy: "use send",
      tool: "oc_message",
    });
    const details = res.details as Record<string, unknown>;
    expect(details.status).toBe("error");
    expect(details.error).toBe("no list action here");
    expect(details.errorContext).toEqual({ kind: "unsupported", remedy: "use send" });
    expect(extractToolErrorContext(res)).toEqual({ kind: "unsupported", remedy: "use send" });
  });

  it("returns undefined for a result with no context", () => {
    expect(extractToolErrorContext({ details: { status: "ok" } })).toBeUndefined();
  });
});
