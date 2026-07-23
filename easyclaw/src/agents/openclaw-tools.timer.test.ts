import { describe, expect, it } from "vitest";
import { createOpenClawTools } from "./openclaw-tools.js";

describe("timer registration", () => {
  it("keeps timer unprefixed for an ordinary agent", () => {
    const names = createOpenClawTools({ agentSessionKey: "agent:main:test" }).map(
      (tool) => tool.name,
    );
    expect(names).toContain("timer");
    expect(names).not.toContain("oc_timer");
  });

  it("excludes passthrough and Engram", () => {
    const passthrough = createOpenClawTools({
      agentSessionKey: "agent:passthrough:test",
    }).map((tool) => tool.name);
    const engram = createOpenClawTools({ agentSessionKey: "agent:engram:test" }).map(
      (tool) => tool.name,
    );

    expect(passthrough).not.toContain("timer");
    expect(engram).not.toContain("timer");
  });
});
