import { describe, expect, it } from "vitest";
import { renderMattermostModelSummaryView } from "./model-picker.js";

describe("Mattermost model picker trailing bracket handling", () => {
  it("drops custom brackets on profile ids while preserving valid chain-entry brackets and model variants", () => {
    const customBracket = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: "anthropic/claude-opus-4-6@anthropic:acme[prod]",
    });
    expect(customBracket.text).toContain("Current: anthropic/claude-opus-4-6");
    expect(customBracket.text).not.toContain("[prod]");
    expect(customBracket.text).not.toContain("acme");

    const modelVariant = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: "anthropic/claude-opus-4-6[1m]@anthropic:acme[team]",
    });
    expect(modelVariant.text).toContain("Current: anthropic/claude-opus-4-6[1m]");
    expect(modelVariant.text).not.toContain("[team]");

    const validChainBracket = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: "anthropic/claude-opus-4-6@anthropic:work[low,harness=claude]",
    });
    expect(validChainBracket.text).toContain("Current: anthropic/claude-opus-4-6[low,harness=claude]");
    expect(validChainBracket.text).not.toContain("work");
  });
});
