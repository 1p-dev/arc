import { describe, expect, it } from "vitest";
import { createPlayerOneTools } from "./player-one-tools.js";

describe("timer registration", () => {
  it("keeps timer unprefixed for an ordinary agent", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:main:test" }).map((tool) => tool.name);
    expect(names).toContain("timer");
    expect(names).not.toContain("oc_timer");
  });

  it("excludes passthrough and Engram", () => {
    const passthrough = createPlayerOneTools({
      agentSessionKey: "agent:passthrough:test",
    }).map((tool) => tool.name);
    const engram = createPlayerOneTools({ agentSessionKey: "agent:engram:test" }).map((tool) => tool.name);

    expect(passthrough).not.toContain("timer");
    expect(engram).not.toContain("timer");
  });
});
