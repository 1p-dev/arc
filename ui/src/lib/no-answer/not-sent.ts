/**
 * A press that the runtime accepted, but whose message never went out (`pressed.notSent`). Only the runtime can know
 * that, so a card without the fact never claims it.
 */

import { switchedAccount, type NoAnswerCard } from "./card";
import type { NoAnswer, NoAnswerPressed } from "./types";

/** Whether the card offers its buttons again. `waits`: nothing has been said in the chat since this card. */
export const canPressAgain = (pressed: NoAnswerPressed, waits: boolean) => pressed.notSent === "open" && waits;

/**
 * The usual card after such a press. The press may have switched the chat all the same, so that and who pays come first:
 * "was switched", since another model can be chosen below the card. "Try again" stands only beside a button that sends.
 */
export function withNotSent(card: NoAnswerCard, n: NoAnswer): NoAnswerCard {
  const sends = n.ownMessage && [card.main, ...card.others].some((button) => button?.kind === "press");
  const { pressed } = n;
  const switched =
    pressed && pressed.choice !== "again"
      ? `This chat was switched to ${pressed.name ?? "another model"} on ${switchedAccount(n, pressed)}. `
      : "";
  const text = `${switched}Your message was not sent.${sends ? " You can try again." : ""}`;
  return { ...card, lines: [...card.lines, { text }] };
}
