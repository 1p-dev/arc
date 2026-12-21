import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { evaluateAvailability } from "../agents/availability/evaluate.js";
import { resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import { readSessionCooldownWait } from "../agents/session-input/store.js";
import { accountDisplayName, authProfileDisplayName } from "../canon/account-name.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getProject, getSessionProjectId } from "../projects/store.js";
import { resolveSessionAccount } from "../sessions/session-account.js";
import { releaseCooldownWaitForSession } from "./composer-queue-runtime.js";
import { clearSessionCooldownWait } from "./session-cooldown-wake.js";

/**
 * Resolve the Accounts-page display name for the cooled account on a session
 * (operator's renamed label, else email, else provider display label — never a
 * raw profile id).
 */
export function resolveCooldownAccountDisplayName(params: {
  entry?: Partial<SessionEntry> | null;
  provider?: string;
  profileId?: string;
}): string | undefined {
  const saved = params.entry?.waiting?.account?.trim();
  if (saved) {
    return saved;
  }
  const explicitProvider =
    params.provider?.trim() || params.entry?.providerOverride?.trim() || params.entry?.modelProvider?.trim();
  const sessionAccount = params.entry ? resolveSessionAccount(params.entry, explicitProvider) : undefined;
  const profileId = params.profileId?.trim() || sessionAccount?.profileId?.trim();

  let store: ReturnType<typeof ensureAuthProfileStore> | undefined;
  try {
    store = ensureAuthProfileStore();
  } catch {
    store = undefined;
  }

  const credential = profileId ? store?.profiles?.[profileId] : undefined;
  const providerId =
    credential?.provider?.trim() ||
    explicitProvider ||
    (profileId && profileId.includes(":") ? profileId.slice(0, profileId.indexOf(":")).trim() : undefined);

  if (credential) {
    const email = "email" in credential && typeof credential.email === "string" ? credential.email : undefined;
    return accountDisplayName({
      accountName: authProfileDisplayName(credential),
      email,
      providerName: providerConsumerLabel(providerId),
    });
  }

  if (providerId) {
    return providerConsumerLabel(providerId);
  }
  return undefined;
}

/**
 * Re-evaluate a session's parked cooldown wait after its model pin changes.
 * If the new resolved model is routable right now (per the unified availability
 * verdict), clears `entry.waiting`, cancels the durable cooldown wake timer,
 * unparks `session_input_queue`, and kicks the queue to drain immediately.
 */
export async function releaseSessionCooldownWaitIfModelRoutable(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry | null;
  provider?: string;
  model?: string;
  now?: number;
}): Promise<boolean> {
  const provider = params.provider?.trim();
  const model = params.model?.trim();
  if (!provider || !model) {
    return false;
  }
  const now = params.now ?? Date.now();

  let hasQueueCooldown = false;
  try {
    hasQueueCooldown = readSessionCooldownWait(getPlayerOneDb(), params.sessionKey, now) !== null;
  } catch {
    hasQueueCooldown = false;
  }
  const hasEntryWait = Boolean(params.entry?.waiting || params.entry?.status === "waiting");
  if (!hasQueueCooldown && !hasEntryWait) {
    return false;
  }

  const agentId = resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg });
  const poolId = (() => {
    if (params.entry?.poolId?.trim()) {
      return params.entry.poolId.trim().toLowerCase();
    }
    try {
      const projectId = getSessionProjectId(params.sessionKey)?.trim() || undefined;
      const project = projectId ? getProject(projectId) : null;
      return resolveActivePoolForContext(
        { agentId, projectId },
        { readProjectDefaultPool: () => project?.defaultPoolId?.trim() || undefined },
      ).poolId;
    } catch {
      return undefined;
    }
  })();

  const sessionAccount = params.entry ? resolveSessionAccount(params.entry, provider) : undefined;
  const namedAccount =
    sessionAccount?.source === "override-user" || sessionAccount?.source === "harness-pin"
      ? sessionAccount.profileId
      : undefined;

  const verdict = evaluateAvailability({
    kind: "chat",
    modelRef: { provider, model },
    ...(namedAccount ? { profileId: namedAccount } : {}),
    ...(poolId ? { poolId } : {}),
    caller: "operator",
    now,
  });

  const routableNow =
    verdict.pickable &&
    (verdict.readyProfiles.length > 0 ||
      verdict.reason === "ready" ||
      verdict.reason === "only_when_picked_account" ||
      verdict.reason === "only_when_picked_model");
  if (!routableNow) {
    return false;
  }

  await clearSessionCooldownWait(params.sessionKey);
  releaseCooldownWaitForSession(params.sessionKey);
  return true;
}
