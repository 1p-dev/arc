/**
 * Card actions an Inbox entry lifted into its answer bar, hidden in the entry's body cards: a decision lives in one
 * place only. The main app's entry view hands the hidden actions to every card in its thread through
 * `HiddenCardActionsContext`.
 *
 * The two helpers are Live arc's (apps-ui/EntryThread.tsx), taken as they are. That file keeps its own copy until
 * Live arc's inbox is deleted: changing it means rebuilding the committed chat-thread bundle for apps.
 */
import { createContext } from "react";
import type { CardRecord } from "@/components/ui-cards/host/cardRecord";
import type { InboxEntryOption, InboxOptionFromCard } from "../../../../../runtime/src/channels/operator/inbox-conversation-contract";

/** Lifted actions by card: `uiId` to the action names its body card no longer shows. Empty in a chat. */
export const HiddenCardActionsContext = createContext<Readonly<Record<string, readonly string[]>>>({});

/** Merge lifted card actions from explicit `hiddenCardActions`, `optionDetails[].fromCard`, and `optionFromCard`. */
export function collectHiddenCardActions(input: {
  hiddenCardActions?: Readonly<Record<string, readonly string[]>>;
  optionDetails?: readonly InboxEntryOption[];
  optionFromCard?: Readonly<Record<string, InboxOptionFromCard>>;
}): Record<string, string[]> {
  const byUiId = new Map<string, Set<string>>();
  const add = (uiId: string, action: string) => {
    if (!uiId || !action) return;
    let set = byUiId.get(uiId);
    if (!set) {
      set = new Set();
      byUiId.set(uiId, set);
    }
    set.add(action);
  };
  if (input.hiddenCardActions) {
    for (const [uiId, actions] of Object.entries(input.hiddenCardActions)) {
      for (const action of actions) add(uiId, action);
    }
  }
  if (input.optionDetails) {
    for (const option of input.optionDetails) {
      if (option.fromCard) add(option.fromCard.uiId, option.fromCard.action);
    }
  }
  if (input.optionFromCard) {
    for (const lifted of Object.values(input.optionFromCard)) {
      if (lifted) add(lifted.uiId, lifted.action);
    }
  }
  const out: Record<string, string[]> = {};
  for (const [uiId, actions] of byUiId) out[uiId] = [...actions];
  return out;
}

/** Remove lifted final-decision buttons from a card spec so decisions live only in the docked bar. */
export function stripLiftedCardActions(card: CardRecord, hiddenActions: readonly string[] | undefined): CardRecord {
  if (!hiddenActions || hiddenActions.length === 0) return card;
  const hidden = new Set(hiddenActions);
  const removedIds = new Set<string>();
  for (const comp of card.spec.components) {
    const action = comp.action as { event?: { name?: unknown }; name?: unknown } | undefined;
    const actionName = typeof action?.event?.name === "string"
      ? action.event.name
      : typeof action?.name === "string"
        ? action.name
        : null;
    if (actionName && hidden.has(actionName)) {
      removedIds.add(comp.id);
    }
  }
  if (removedIds.size === 0) return card;

  const components = card.spec.components
    .filter((comp) => !removedIds.has(comp.id))
    .map((comp) => {
      if (Array.isArray(comp.children)) {
        const nextChildren = comp.children.filter((child) => typeof child !== "string" || !removedIds.has(child));
        if (nextChildren.length !== comp.children.length) {
          return { ...comp, children: nextChildren };
        }
      }
      return comp;
    });

  return {
    ...card,
    spec: { ...card.spec, components },
    finalActions: card.finalActions.filter((name) => !hidden.has(name)),
  };
}

