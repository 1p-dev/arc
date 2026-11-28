import { UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE, planCardUpdate } from "../../ui-cards/build.js";
import { type CardEditsService, editableFieldKeys } from "../../ui-cards/card-edits.js";
import { readDataPath } from "../../ui-cards/spec-fields.js";
import type { UiInstancesStore } from "../../ui-cards/store.js";
import type { CardLimits, CardRecord, LocatedError } from "../../ui-cards/types.js";
import { MAX_LOCATED_ERRORS } from "../../ui-cards/validate.js";
import { workspaceCallerContext } from "../../workspaces/access.js";
import { checkCardWorkspaceLinksAccess } from "../../workspaces/card-workspace-links.js";
import { toolText, type UiTool, type UiToolContext } from "./ui-show.js";

/**
 * `ui_update { uiId, patches, close?, reset? }` (seam S3), owner session only.
 *
 * Patches change, by JSON pointer (`set`, `merge`, `delete`), the data model
 * the card's components bind, the data the agent gave `ui_show`
 * (`ui-cards/build.ts` `planCardUpdate`).
 * Every change bumps the revision, so a press prepared against the old card
 * is refused as stale and the operator presses again on what they now see.
 * `reset` reopens an answered or closed card for another answer: the round
 * moves on and the next answer is a revision. `close` closes a card that waits
 * for an answer; a card that only shows something has nothing to close and is
 * left as it is, with no new revision. The plan is `ui-cards/build.ts`'s, so
 * the rebuild replays an update the same way.
 *
 * `read: true` changes nothing: it returns the card's input fields as the person has them now, saved as they type
 * (`ui-cards/card-edits.ts`), and which of them differ from what the card drew. It is a read on this tool rather than
 * a tool of its own so every agent holding the card tools carries one more parameter, not one more tool, and so the
 * read has the update's own gate: only the chat that showed the card reads it.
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
            description: "A JSON pointer into the data you gave ui_show, e.g. /items/2/image.",
          },
          value: { description: "The new value for set, or the object to merge." },
        },
      },
      description: "Changes to the card's data, applied in order.",
    },
    close: {
      type: "boolean",
      description:
        "Close a card that waits for an answer (a question, a form, a confirm). A card that only shows something cannot be closed or removed: it stays in the chat; patch it or show a new card, and never tell the person it was removed.",
    },
    reset: { type: "boolean", description: "Reopen the card for another answer." },
    read: {
      type: "boolean",
      description:
        "Change nothing: return the card's fields as the person has them now, their edits saved as they type, and which differ from what you drew. Send it alone.",
    },
  },
} as const;

export const UI_UPDATE_LABEL = "Update Card";
export const UI_UPDATE_DESCRIPTION =
  "Change a card you showed earlier, in place: patch the data its components bind, close one that waits for an answer, or reset it for another answer. " +
  "A card that only shows something stays in the chat and cannot be removed. Every change makes the card a new revision.";

/** The tool over an installed store; `ui-show.ts` `createUiUpdateTool` is what the registrar binds. */
export function buildUiUpdateTool(
  ctx: UiToolContext,
  deps: {
    store: UiInstancesStore;
    limits: Pick<CardLimits, "maxDataBytes">;
    edits?: Pick<CardEditsService, "read">;
    checkWorkspaceLinks?: (
      card: { spec: CardRecord["spec"]; data: Record<string, unknown> },
      ctx: UiToolContext,
    ) => Promise<LocatedError[]>;
  },
): UiTool {
  return {
    name: "ui_update",
    label: UI_UPDATE_LABEL,
    description: UI_UPDATE_DESCRIPTION,
    parameters: UiUpdateInput,
    async execute(_id, params) {
      const uiId = typeof params.uiId === "string" ? params.uiId.trim() : "";
      const card = uiId ? deps.store.get(uiId) : null;
      if (!card || card.sessionKey !== (ctx.sessionKey ?? "")) {
        return toolText({ error: "ui_unknown", message: "No card with that id in this chat." });
      }
      if (params.read === true) {
        if (params.patches !== undefined || params.close !== undefined || params.reset !== undefined) {
          return toolText({ error: "ui_invalid", message: "read changes nothing: send it alone, then update." });
        }
        const read = deps.edits?.read(card) ?? {
          values: Object.fromEntries(editableFieldKeys(card).map((key) => [key, readDataPath(card.data, `/${key}`)])),
          edited: [],
        };
        return toolText({ uiId: card.uiId, state: card.state, round: card.round, revision: card.revision, ...read });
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
        return toolText({
          uiId: card.uiId,
          state: card.state,
          round: card.round,
          revision: card.revision,
          message: UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE,
        });
      }
      const checkWorkspaceLinks =
        deps.checkWorkspaceLinks ??
        ((patched, toolCtx) =>
          checkCardWorkspaceLinksAccess(
            patched,
            workspaceCallerContext({
              agentId: toolCtx.agentId,
              sessionKey: toolCtx.sessionKey,
              sandboxed: toolCtx.sandboxed === true,
              runId: toolCtx.runId,
            }),
          ));
      const workspaceErrors = await checkWorkspaceLinks({ spec: card.spec, data: plan.data }, ctx);
      if (workspaceErrors.length > 0) {
        return toolText({
          error: "ui_invalid",
          message: "A workspace link in the patched card cannot be opened by this agent, so the card is unchanged.",
          errors: workspaceErrors.slice(0, MAX_LOCATED_ERRORS),
        });
      }
      const updated = deps.store.transition(card.uiId, card.state, plan.state, {
        expectRevision: card.revision,
        data: plan.data,
        round: plan.round,
        revision: plan.revision,
        ...(plan.reset ? { pressKey: null, pendingSince: null, answeredEntryId: null } : {}),
      });
      if (!updated) {
        return toolText({
          error: "ui_conflict",
          message: "The card changed while this update ran. Read it and try again.",
        });
      }
      return toolText({ uiId: updated.uiId, state: updated.state, round: updated.round, revision: updated.revision });
    },
  };
}
