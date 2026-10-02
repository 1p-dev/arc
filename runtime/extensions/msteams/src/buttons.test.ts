import { describe, expect, it } from "vitest";
import { buildMSTeamsButtonsCard } from "./buttons.js";
import { resolveMSTeamsCardPressText } from "./card-press.js";

describe("buildMSTeamsButtonsCard", () => {
  it("leads with the text and gives each button an Action.Submit whose press hands back its value", () => {
    const card = buildMSTeamsButtonsCard({
      text: "Run `rm -rf build`?",
      interactive: {
        blocks: [
          {
            type: "buttons",
            buttons: [
              { label: "Once", value: "exa:allow-once:ap-1", style: "primary" },
              { label: "Always", value: "exa:allow-always:ap-1" },
              { label: "No", value: "exa:deny:ap-1", style: "danger" },
            ],
          },
        ],
      },
    }) as { body: Array<{ type: string; text: string; wrap: boolean }>; actions: Array<Record<string, unknown>> };

    expect(card.body).toEqual([{ type: "TextBlock", text: "Run `rm -rf build`?", wrap: true }]);
    expect(card.actions.map((action) => [action.title, action.style])).toEqual([
      ["Once", "positive"],
      ["Always", undefined],
      ["No", "destructive"],
    ]);
    expect(card.actions.map((action) => resolveMSTeamsCardPressText(action.data))).toEqual([
      "exa:allow-once:ap-1",
      "exa:allow-always:ap-1",
      "exa:deny:ap-1",
    ]);
  });

  it("makes a select's options buttons and keeps a text block the payload carried", () => {
    const card = buildMSTeamsButtonsCard({
      interactive: {
        blocks: [
          { type: "text", text: "Pick one" },
          { type: "select", options: [{ label: "A", value: "a" }] },
        ],
      },
    }) as { body: Array<{ text: string }>; actions: Array<{ title: string }> };
    expect(card.body.map((block) => block.text)).toEqual(["Pick one"]);
    expect(card.actions.map((action) => action.title)).toEqual(["A"]);
  });

  it("is no card when there is nothing to press", () => {
    expect(buildMSTeamsButtonsCard({ text: "hi" })).toBeUndefined();
    expect(
      buildMSTeamsButtonsCard({ text: "hi", interactive: { blocks: [{ type: "text", text: "x" }] } }),
    ).toBeUndefined();
  });
});
