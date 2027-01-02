import { describe, expect, it } from "vitest";
import { agentShowedCardInTab } from "./card-shown-in-tab";

const show = (uiId: string, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "tool-call", toolName: "ui_show", result: JSON.stringify({ uiId, status: "waiting", ...extra }) }],
});

describe("whether the agent showed a card in a tab", () => {
  it("is what the card's own call says, and unknown when that call is not loaded", () => {
    const messages = [show("ui_one", { tabId: "t1" }), { content: "words" }, show("ui_two")];
    expect(agentShowedCardInTab(messages, "ui_one")).toBe(true);
    expect(agentShowedCardInTab(messages, "ui_two")).toBe(false);
    expect(agentShowedCardInTab(messages, "ui_three")).toBeNull();
  });
});
