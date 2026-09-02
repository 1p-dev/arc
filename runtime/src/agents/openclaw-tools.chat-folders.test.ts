import { describe, expect, it } from "vitest";

import { createEasyTools } from "./openclaw-tools.js";

describe("chat_folders registration", () => {
  it("keeps chat_folders unprefixed for an ordinary agent", () => {
    const names = createEasyTools({ agentSessionKey: "agent:main:test" }).map(
      (tool) => tool.name,
    );

    expect(names).toContain("chat_folders");
    expect(names).not.toContain("oc_chat_folders");
  });

  it("excludes passthrough and Engram", () => {
    const passthrough = createEasyTools({
      agentSessionKey: "agent:passthrough:test",
    }).map((tool) => tool.name);
    const engram = createEasyTools({ agentSessionKey: "agent:engram:test" }).map(
      (tool) => tool.name,
    );

    expect(passthrough).not.toContain("chat_folders");
    expect(engram).not.toContain("chat_folders");
  });
});
