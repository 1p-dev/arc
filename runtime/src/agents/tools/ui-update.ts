import { UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE, planCardUpdate, type RefillTemplateCard } from "../../ui-cards/build.js";
import type { UiInstancesStore } from "../../ui-cards/store.js";
import type { CardLimits } from "../../ui-cards/types.js";
import { MAX_LOCATED_ERRORS } from "../../ui-cards/validate.js";
import { filledPaths, toolText, type UiTool, type UiToolContext } from "./ui-show.js";

/**
 * `ui_update { uiId, patches, close?, reset? }` (seam S3), owner session only.
 *
 * Patches change, by JSON pointer (`set`, `merge`, `delete`), the data the
 * agent gave `ui_show`: a components card's data model, or a template card's
 * template data, which then fills the template again so the card's layout
 * follows (`ui-cards/build.ts` `planCardUpdate`).
 * Every change bumps the revision, so a press prepared against the old card
 * is refused as stale and the operator presses again on what they now see.
 * `reset` reopens an answered or closed card for another answer: the round
 * moves on and the next answer is a revision. `close` closes a card that waits
 * for an answer; a card that only shows something has nothing to close and is
 * left as it is, with no new revision. The plan is `ui-cards/build.ts`'s, so
 * the rebuild replays an update the same way.
 */

export const UiUpdateInput = {
  type: "object",
  required: ["uiId"],
  properties: {
    uiId: { type: "string", description: "The card's id from ui_show." },
    patches: {
      type: "array",
      items: {
        type: "object",
        required: ["op", "path"],
        properties: {
          op: { type: "string", enum: ["set", "merge", "delete"] },
          path: {
            type: "string",
            description: "A JSON pointer into the data you gave ui_show (a template's data for a template card), e.g. /items/2/image.",
          },
          value: { description: "The new value for set, or the object to merge." },
        },
      },
      description: "Changes to the card's data, applied in order. A template card is filled again from it.",
    },
    close: { type: "boolean", description: "Close the card." },
    reset: { type: "boolean", description: "Reopen the card for another answer." },
  },
} as const;

export const UI_UPDATE_LABEL = "Update Card";
export const UI_UPDATE_DESCRIPTION =
  "Change a card you showed earlier, in place: patch the data you gave ui_show (a template card is filled again, so added pictures, prices or rows appear), close it, or reset it for another answer. " +
  "Every change makes the card a new revision.";

/** The tool over an installed store; `ui-show.ts` `createUiUpdateTool` is what the registrar binds. */
export function buildUiUpdateTool(
  ctx: UiToolContext,
  deps: { store: UiInstancesStore; limits: Pick<CardLimits, "maxDataBytes">; refill: RefillTemplateCard },
): UiTool {
  return {
    name: "ui_update",
    label: UI_UPDATE_LABEL,
    description: UI_UPDATE_DESCRIPTION,
    parameters: UiUpdateInput,
    async execute(_id, params) {
      const uiId = typeof params.uiId === "string" ? params.uiId.trim() : "";
      const card = uiId ? deps.store.get(uiId) : null;
      if (!card) {
        return toolText({ error: "ui_unknown", message: "No card with that id." });
      }
      if (card.sessionKey !== (ctx.sessionKey ?? "")) {
        return toolText({ error: "ui_not_owner", message: "Only the chat that showed a card can change it." });
      }
      const plan = planCardUpdate(card, params, deps);
      if (!plan.ok) {
        return toolText(
          plan.errors
            ? { error: "ui_invalid", message: plan.message, errors: plan.errors.slice(0, MAX_LOCATED_ERRORS) }
            : { error: "ui_invalid", message: plan.message },
        );
      }
      if (plan.unchanged) {
        return toolText({ uiId: card.uiId, state: card.state, round: card.round, revision: card.revision, message: UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE });
      }
      const updated = deps.store.transition(card.uiId, card.state, plan.state, {
        expectRevision: card.revision,
        data: plan.data,
        ...(plan.refilled ? { spec: plan.refilled.spec, template: plan.refilled.template } : {}),
        round: plan.round,
        revision: plan.revision,
        ...(plan.reset ? { pressKey: null, pendingSince: null, answeredEntryId: null } : {}),
      });
      if (!updated) {
        return toolText({ error: "ui_conflict", message: "The card changed while this update ran. Read it and try again." });
      }
      // A refilled template card says which pictures it filled from this chat's
      // own pages, and keeps them beside the result for the rebuild, as ui_show does.
      const filled = plan.refilled?.template.filled ?? [];
      const result = toolText({
        uiId: updated.uiId,
        state: updated.state,
        round: updated.round,
        revision: updated.revision,
        ...(filled.length > 0 ? { filled: filledPaths(filled) } : {}),
      });
      return filled.length > 0 ? { ...result, details: { filled } } : result;
    },
  };
}
