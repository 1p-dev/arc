import { describe, expect, it } from "vitest";
import { createOpenClawTools } from "./openclaw-tools.js";

describe("summarise_file registration", () => {
  it("keeps the system-wide tool unprefixed for ordinary agents", () => {
    const names = createOpenClawTools({ agentSessionKey: "agent:main:test" }).map(
      (tool) => tool.name,
    );
    expect(names).toContain("summarise_file");
    expect(names).not.toContain("oc_summarise_file");
  });

  it("does not add tools to the passthrough agent", () => {
    const names = createOpenClawTools({ agentSessionKey: "agent:passthrough:test" }).map(
      (tool) => tool.name,
    );
    expect(names).not.toContain("summarise_file");
  });
});
