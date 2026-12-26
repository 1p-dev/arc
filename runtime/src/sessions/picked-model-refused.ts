/**
 * `error.details` of a message refused for what was picked with it. The message is not kept in the chat
 * (`isUnkeptPickRefusal`), so the sender's page still has to hold it, with the reason in the error's message.
 */
export const PICKED_MODEL_REFUSED_REASON = "picked_model_refused";
/** Refused for another pick, or because no pick can be used now. */
export const PICKS_REFUSED_REASON = "picks_refused";

export type PickedModelRefusedDetails = { reason: typeof PICKED_MODEL_REFUSED_REASON; model: string };
export type PicksRefusedDetails = { reason: typeof PICKS_REFUSED_REASON; pick?: "poolId" | "runOn" };

export function pickedModelRefusedDetails(model: string): PickedModelRefusedDetails {
  return { reason: PICKED_MODEL_REFUSED_REASON, model };
}

/** `pick` names the one refused; left out when it is all of them. */
export function picksRefusedDetails(pick?: PicksRefusedDetails["pick"]): PicksRefusedDetails {
  return { reason: PICKS_REFUSED_REASON, ...(pick ? { pick } : {}) };
}

export function isUnkeptPickRefusal(reason: unknown): boolean {
  return reason === PICKED_MODEL_REFUSED_REASON || reason === PICKS_REFUSED_REASON;
}
