/**
 * Which cards the chat draws in a frame (DECISIONS 46 and 47).
 *
 * A card is part of the agent's reply. A frame, the card's own surface
 * around it, is for a card that is one object with a footer or a submit: a
 * form (the root is a FormFlow) and anything that waits for an answer through
 * its final actions (a confirm, a choice selector with its footer, a plan to
 * approve). A list of items or results, a deck and any other display card
 * sits directly in the reply with no outer surface: its rows or faces carry
 * their own. A deck is never framed, even when its fan picks: the stack is
 * the card's surface (DECISIONS 44).
 *
 * Decided from the card's spec and final actions alone, so the same card is
 * framed or not on every page, reload and tab.
 */
import type { CardRecord } from "../host/cardRecord";

export type CardFrame = "frame" | "bare";

type Component = { id?: unknown; component?: unknown; children?: unknown };

export function cardFrame(card: Pick<CardRecord, "spec" | "finalActions">): CardFrame {
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  const byId = new Map(components.map((component) => [component.id, component]));
  const root = byId.get("root");
  if (root?.component === "FormFlow") return "frame";
  const children = Array.isArray(root?.children) ? root.children : [];
  if (children.some((id) => byId.get(id)?.component === "CardStack")) return "bare";
  return Array.isArray(card.finalActions) && card.finalActions.length > 0 ? "frame" : "bare";
}
