/**
 * chat.activity carries who pinned the chat's model when it was not the
 * operator (`modelInitiatedBy`); the settings reader keeps it only beside a
 * pin, and only the actors the runtime writes.
 */
import { describe, expect, it } from "vitest";
import { sessionSettingsFromActivity } from "@/hooks/useChatSync";

describe("sessionSettingsFromActivity: the pin's actor", () => {
  it("reads an agent's or Auto's pin", () => {
    for (const actor of ["agent", "auto", "rule"] as const) {
      expect(
        sessionSettingsFromActivity({ providerOverride: "openai", modelOverride: "gpt-5.5", modelInitiatedBy: actor })
          .modelInitiatedBy,
      ).toBe(actor);
    }
  });

  it("has none for the operator, for an unknown value, or with no pin", () => {
    expect(sessionSettingsFromActivity({ providerOverride: "openai", modelOverride: "gpt-5.5" }).modelInitiatedBy).toBeNull();
    expect(
      sessionSettingsFromActivity({ providerOverride: "openai", modelOverride: "gpt-5.5", modelInitiatedBy: "robot" })
        .modelInitiatedBy,
    ).toBeNull();
    expect(sessionSettingsFromActivity({ modelInitiatedBy: "auto" }).modelInitiatedBy).toBeNull();
  });
});
