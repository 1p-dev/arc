/**
 * The account a person picked for a chat, for the helper jobs that work for it (search ranking, browser locate, team
 * placement): the job's chat route asks it first, so the chat's helpers are paid by the account its messages are.
 *
 * Only a person's pick counts: an account Arc placed or moved the chat to, Auto chose, an agent named or a spawned
 * helper inherited is not one. The pick serves a job only where it could serve it by itself now. Resting, switched off,
 * outside the chat's pool, unable to run the model or used only when picked, it is passed over, and the job chooses its
 * account as it does without a pick. An account kept back from placement (`auth.placement.reserve`) serves the jobs of
 * a chat a person picked it for.
 */

import { loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { parsePinnedModelOverride } from "../auth-profiles/payer-affinity.js";
import { readAccountPlace } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { effectiveTurnUseContext } from "../turn-use-scope.js";
import type { HelperModelContext } from "./helper-model.runtime.js";

type PickFields = Pick<
  SessionEntry,
  | "modelOverride"
  | "modelInitiatedBy"
  | "modelOnPlan"
  | "modelPromotedFrom"
  | "modelAccountByArc"
  | "repinNotice"
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "authProfileOverrideSpawned"
>;

/**
 * Whether Arc moved the chat onto its current pin, which keeps the stamp of who chose the one before it. Any notice of a
 * move counts, whatever model it names: a later redirect rewrites the pin and not the notice, and a new pick clears it.
 */
function movedByArc(row: PickFields): boolean {
  return Boolean(row.modelOnPlan || row.modelPromotedFrom || row.modelAccountByArc || row.repinNotice);
}

/** The account a person picked on this session row, or undefined when nobody did. */
export function accountPickedByPerson(row: PickFields | undefined): string | undefined {
  // No stamp means a person chose the model, and with it the account (`SessionEntry.modelInitiatedBy`).
  // The spawn's label is read by itself: a redirect to a migrated account leaves it while it moves the account into the
  // model, and every new pick clears it.
  if (!row || row.modelInitiatedBy || row.authProfileOverrideSpawned) {
    return undefined;
  }
  const pin = row.modelOverride?.trim() ? parsePinnedModelOverride(row.modelOverride) : undefined;
  if (pin && movedByArc(row)) {
    return undefined;
  }
  return (
    pin?.profileId ??
    (row.authProfileOverrideSource === "user" ? row.authProfileOverride?.trim() || undefined : undefined)
  );
}

/** The picked account of the job's chat, when it may serve this model for the job now. Never throws. */
export function pickedAccountForHelper(
  ctx: HelperModelContext,
  ref: { provider: string; model: string },
  poolId: string | undefined,
): string | undefined {
  if (!ctx.sessionKey) {
    return undefined;
  }
  try {
    const cfg = ctx.config ?? loadConfig();
    const storePath = resolveStorePath(cfg.session?.store, { agentId: ctx.agentId });
    const profileId = accountPickedByPerson(SessionStore.get(storePath, ctx.sessionKey));
    if (!profileId) {
      return undefined;
    }
    const store = ensureAuthProfileStore(ctx.agentDir, { allowKeychainPrompt: false });
    // Read apart from the verdict: a model allowed for chat lifts this place there, and the pick was for the chat.
    if (readAccountPlace(store, profileId, "chat", ref.model, ref.provider) === "not_routable") {
      return undefined;
    }
    const { unattended, outside } = effectiveTurnUseContext(undefined);
    const { reason } = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: ref.provider, model: ref.model },
        profileId,
        ...(poolId ? { poolId } : {}),
        caller: "automatic",
        context: { unattended, outside },
      },
      { store },
    );
    // A model used only when picked was chosen by the step before this one; its account can serve it.
    return reason === "ready" || reason === "only_when_picked_model" ? profileId : undefined;
  } catch {
    return undefined;
  }
}
