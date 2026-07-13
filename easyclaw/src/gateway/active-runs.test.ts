import { describe, expect, it } from "vitest";
import { countActiveAgentsForInstance } from "./active-runs.js";

describe("countActiveAgentsForInstance", () => {
  it("counts distinct running agents and ignores stale gateway runs", () => {
    expect(
      countActiveAgentsForInstance(
        [
          { sessionKey: "agent:researcher:main", instanceId: "current" },
          { sessionKey: "agent:researcher:subagent:one", instanceId: "current" },
          { sessionKey: "agent:writer:main", instanceId: "current" },
          { sessionKey: "agent:old:main", instanceId: "previous" },
        ],
        "current",
      ),
    ).toBe(2);
  });

  it("treats a legacy unscoped run as the main agent", () => {
    expect(
      countActiveAgentsForInstance([{ sessionKey: "main", instanceId: "current" }], "current"),
    ).toBe(1);
  });
});
