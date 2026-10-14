import type { InteractiveReply } from "player-one/plugin-sdk/interactive-runtime";
import { MSTEAMS_BUTTON_VALUE_KEY } from "./card-press.js";

/** Teams shows at most this many actions on one card; the rest would be dropped. */
const MAX_CARD_ACTIONS = 20;

type CardAction = {
  type: "Action.Submit";
  title: string;
  data: Record<string, string>;
  style?: "positive" | "destructive";
};

/**
 * A message with buttons (an operator question's choices, an approval's
 * Once, Always and No, an agent's own) as an Adaptive Card: the text, then
 * one `Action.Submit` per button carrying its value under
 * `MSTEAMS_BUTTON_VALUE_KEY`, which a press hands back (`card-press.ts`).
 * A select's options become buttons. Undefined when there is nothing to press.
 */
export function buildMSTeamsButtonsCard(params: {
  text?: string;
  interactive?: InteractiveReply;
}): Record<string, unknown> | undefined {
  const blocks = params.interactive?.blocks ?? [];
  const actions: CardAction[] = [];
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      texts.push(block.text);
    } else if (block.type === "buttons") {
      for (const button of block.buttons) {
        actions.push({
          type: "Action.Submit",
          title: button.label,
          data: { [MSTEAMS_BUTTON_VALUE_KEY]: button.value },
          ...(button.style === "primary" || button.style === "success"
            ? { style: "positive" as const }
            : button.style === "danger"
              ? { style: "destructive" as const }
              : {}),
        });
      }
    } else if (block.type === "select") {
      for (const option of block.options) {
        actions.push({
          type: "Action.Submit",
          title: option.label,
          data: { [MSTEAMS_BUTTON_VALUE_KEY]: option.value },
        });
      }
    }
  }
  if (actions.length === 0) {
    return undefined;
  }
  const lead = params.text?.trim();
  const body = [...(lead ? [lead] : []), ...texts.filter((text) => text.trim() && text.trim() !== lead)].map(
    (text) => ({ type: "TextBlock", text, wrap: true }),
  );
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body,
    actions: actions.slice(0, MAX_CARD_ACTIONS),
  };
}
