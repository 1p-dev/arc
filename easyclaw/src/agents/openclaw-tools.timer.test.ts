import { describe, expect, it } from "vitest";
import { createEasyTools } from "./openclaw-tools.js";

describe("timer registration", () => {
  it("keeps timer unprefixed for an ordinary agent", () => {
    const names = createEasyTools({ agentSessionKey: "agent:main:test" }).map(
      (tool) => tool.name,
    );
    expect(names).toContain("timer");
    expect(names).not.toContain("oc_timer");
  });

  it("excludes passthrough and Engram", () => {
    const passthrough = createEasyTools({
      agentSessionKey: "agent:passthrough:test",
    }).map((tool) => tool.name);
    const engram = createEasyTools({ agentSessionKey: "agent:engram:test" }).map(
      (tool) => tool.name,
    );

    expect(passthrough).not.toContain("timer");
    expect(engram).not.toContain("timer");
  });
});
