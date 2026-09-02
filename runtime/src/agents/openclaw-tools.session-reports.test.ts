import { describe, expect, it } from "vitest";

import { createEasyTools } from "./openclaw-tools.js";

describe("session_reports registration", () => {
  it("keeps session_reports unprefixed for an ordinary agent", () => {
    const names = createEasyTools({ agentSessionKey: "agent:main:test" }).map(
      (tool) => tool.name,
    );

    expect(names).toContain("session_reports");
    expect(names).not.toContain("oc_session_reports");
  });
});
