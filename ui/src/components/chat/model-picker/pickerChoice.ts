import type { ModelEffortState } from "@/hooks/useModelEffortState";

/**
 * What the picker's bottom bar can apply to a chat: one model of the
 * operator's choosing, whatever the operator's routing gives, or (a new chat
 * only) Auto, which asks the decision model after the first message.
 *
 * Choosing a row or a segment only highlights a choice; Use applies it.
 */
export type PickerChoice = { kind: "model"; ref: string } | { kind: "routing" } | { kind: "auto" };

/** The choice the chat is on now, which the picker opens highlighting. */
export function currentChoice(
  state: Pick<ModelEffortState, "activeModel" | "autoModel" | "routeIsAutoPick" | "chosenBy">,
): PickerChoice {
  // A pin Auto chose is Auto's choice, as the chip says (the runtime's record,
  // lib/modelChosenBy.ts), so the picker opens on Auto, not on "This model".
  if (state.activeModel !== null) {
    return state.chosenBy?.by === "auto" ? { kind: "auto" } : { kind: "model", ref: state.activeModel };
  }
  // A route that is itself an Auto pick means Auto when the chat follows it,
  // so it reads as routing, not as a second way to be on Auto.
  if (state.autoModel && !state.routeIsAutoPick) return { kind: "auto" };
  return { kind: "routing" };
}

export function sameChoice(a: PickerChoice, b: PickerChoice): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind !== "model" || b.kind !== "model" || a.ref === b.ref;
}

/** A stable string for a choice, to notice when the chat's own choice moved. */
export function choiceKey(choice: PickerChoice): string {
  return choice.kind === "model" ? `model:${choice.ref}` : choice.kind;
}

/**
 * Whether an effort change on Auto keeps a pin Auto chose when the routed
 * model differs from it ("This model"), instead of moving to Your routing.
 * Off: the operator asked for Your routing (T-ca78baf884a5); the differing
 * case is with him, and this is the switch.
 */
export const EFFORT_OFF_AUTO_KEEPS_DIFFERING_PIN = false;

/**
 * Where the highlight goes when the effort is changed while Auto is
 * highlighted. Auto chooses the model and its effort itself, so a level set
 * by hand cannot ride with it: the choice moves to Your routing, which takes
 * the level, or (with the switch above) to Auto's own pin when routing would
 * give another model. `pin` is the chat's own model, null when it has none.
 */
export function choiceForEffortOffAuto(
  pin: string | null,
  routingModel: string | null,
  keepDifferingPin: boolean,
): PickerChoice {
  if (keepDifferingPin && pin && pin !== routingModel) return { kind: "model", ref: pin };
  return { kind: "routing" };
}
