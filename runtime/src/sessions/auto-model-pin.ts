/**
 * The model Auto pinned on a chat. A person's pick is never swapped; Auto's is routing's own answer for the chat, so
 * when its connection refuses the model, the chat goes on with the provider's next one and stays there.
 */

import { parsePinnedModelOverride, resolveStoredSessionPinProfileId } from "../agents/auth-profiles/payer-affinity.js";
import type { AutoPickOrigin } from "../agents/routing/router.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { readModelInitiatedBy } from "./model-initiated-by.js";

type Ref = { provider: string; model: string };

/** The fields of a chat's entry that say whether Auto made its pin, and how. */
type AutoPinFields = Pick<
  SessionEntry,
  "modelOverride" | "authProfileOverride" | "authProfileOverrideSource" | "modelInitiatedBy" | "autoModelChoice"
>;

/** How Auto came to the chat's own pin, or undefined when the pin isn't Auto's. */
export function autoPinOrigin(entry: AutoPinFields | undefined): AutoPickOrigin | undefined {
  if (!entry?.modelOverride || readModelInitiatedBy(entry.modelInitiatedBy) !== "auto") {
    return undefined;
  }
  const { via = "auto", route, rule } = entry.autoModelChoice ?? {};
  const profileId = resolveStoredSessionPinProfileId(entry);
  return {
    via,
    ...(route ? { scope: route } : {}),
    ...(rule ? { ruleId: rule } : {}),
    ...(profileId ? { profileId } : {}),
  };
}

/** Whether the chat is still on this model as Auto's pin: false once someone picked another while a turn ran. */
export function isAutoPinOn(entry: SessionEntry, ref: Ref): boolean {
  return (
    autoPinOrigin(entry) !== undefined &&
    entry.providerOverride === ref.provider &&
    parsePinnedModelOverride(entry.modelOverride ?? "").model === ref.model
  );
}

/** `isAutoPinOn` for a run that started on such a pin: a thread runs on its parent's until it gets one of its own. */
export function stillOnAutoPin(entry: SessionEntry, ref: Ref, origin: AutoPickOrigin): boolean {
  return origin.ofParent ? !entry.modelOverride : isAutoPinOn(entry, ref);
}

/**
 * Move Auto's pin from the refused model to the one of the same provider that answered, on the account the pin names,
 * still as Auto's choice. The chat's account, effort and pending notice stay, as this is no new pick. False, and nothing
 * changed, when the chat is on another model by now or someone else chose it.
 */
export function moveAutoModelPin(entry: SessionEntry, refused: Ref, served: Ref): boolean {
  if (!isAutoPinOn(entry, refused) || served.provider !== refused.provider) {
    return false;
  }
  const pinned = parsePinnedModelOverride(entry.modelOverride ?? "");
  entry.modelOverride = pinned.profileId ? `${served.model}@${pinned.profileId}` : served.model;
  // The chat is on the model it has pinned: nothing stands in for another any more.
  entry.fallbackNoticeSelectedModel = undefined;
  entry.fallbackNoticeActiveModel = undefined;
  entry.fallbackNoticeReason = undefined;
  if (entry.autoModelChoice) {
    entry.autoModelChoice = { ...entry.autoModelChoice, model: `${served.provider}/${served.model}` };
  }
  return true;
}
