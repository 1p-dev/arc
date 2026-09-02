import { describe, expect, it } from "vitest";
import { classifySessionKind } from "./sessions-helpers.js";

describe("classifySessionKind", () => {
  it("classifies the requester's canonical main target as main", () => {
    expect(
      classifySessionKind({
        key: "agent:ops:main",
        gatewayKind: "direct",
        alias: "main",
        mainKey: "main",
        mainTargetKey: "agent:ops:main",
      }),
    ).toBe("main");
  });

  it("leaves other agents' mains as other (requester-relative semantics)", () => {
    expect(
      classifySessionKind({
        key: "agent:other:main",
        gatewayKind: "direct",
        alias: "main",
        mainKey: "main",
        mainTargetKey: "agent:ops:main",
      }),
    ).toBe("other");
  });

  it("keeps legacy alias/mainKey classification without a target", () => {
    expect(classifySessionKind({ key: "main", alias: "main", mainKey: "main" })).toBe("main");
    expect(classifySessionKind({ key: "cron:job1", alias: "main", mainKey: "main" })).toBe("cron");
    expect(classifySessionKind({ key: "agent:ops:main", alias: "main", mainKey: "main" })).toBe(
      "other",
    );
  });
});
