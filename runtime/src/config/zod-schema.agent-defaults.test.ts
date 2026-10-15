import { describe, expect, it } from "vitest";
import { AgentDefaultsSchema } from "./zod-schema.agent-defaults.js";

describe("agent defaults schema", () => {
  it("accepts subagent archiveAfterMinutes=0 to disable archiving", () => {
    expect(() =>
      AgentDefaultsSchema.parse({
        subagents: {
          archiveAfterMinutes: 0,
        },
      }),
    ).not.toThrow();
  });

  it("takes the installation's judgement model as provider/model, and refuses anything else", () => {
    expect(
      AgentDefaultsSchema.parse({ judgementModel: " player-one-fixture-media/media-judge " })?.judgementModel,
    ).toBe("player-one-fixture-media/media-judge");
    for (const judgementModel of ["media-judge", "/media-judge", "player-one-fixture-media/", "a b/c"]) {
      expect(AgentDefaultsSchema.safeParse({ judgementModel }).success).toBe(false);
    }
  });
});
