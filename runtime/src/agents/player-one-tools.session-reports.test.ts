import { describe, expect, it } from "vitest";
import { createPlayerOneTools } from "./player-one-tools.js";

describe("session_reports registration", () => {
  it("keeps session_reports unprefixed for an ordinary agent", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:main:test" }).map((tool) => tool.name);

    expect(names).toContain("session_reports");
    expect(names).not.toContain("oc_session_reports");
  });
});
