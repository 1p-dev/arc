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

  it("refuses the retired one-pick model settings: each kind's list holds that choice now", () => {
    expect(AgentDefaultsSchema.safeParse({ judgementModel: "player-one-fixture-media/media-judge" }).success).toBe(
      false,
    );
    expect(AgentDefaultsSchema.safeParse({ pdfModel: { primary: "openai/gpt-5-mini" } }).success).toBe(false);
  });
});
