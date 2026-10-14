import { describe, expect, it } from "vitest";
import { createPlayerOneTools } from "./player-one-tools.js";

describe("chat_folders registration", () => {
  it("keeps chat_folders unprefixed for an ordinary agent", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:main:test" }).map((tool) => tool.name);

    expect(names).toContain("chat_folders");
    expect(names).not.toContain("oc_chat_folders");
  });

  it("excludes passthrough and Engram", () => {
    const passthrough = createPlayerOneTools({
      agentSessionKey: "agent:passthrough:test",
    }).map((tool) => tool.name);
    const engram = createPlayerOneTools({ agentSessionKey: "agent:engram:test" }).map((tool) => tool.name);

    expect(passthrough).not.toContain("chat_folders");
    expect(engram).not.toContain("chat_folders");
  });
});
