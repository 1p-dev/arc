import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveSessionAccount } from "../sessions/session-account.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { agentsMayUseAccount } from "./auth-profiles/agent-use.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";

const log = createSubsystemLogger("agents/compaction-account");

export type CompactionAccountDecision = { profileId?: string } | { skip: "account_unavailable" };

/**
 * The account the separate compactor runs on (`chat.compact` and `/compact`): the session's own
 * (`sessions/session-account.ts`), so a spawned session, which has no override, does not compact on whichever account
 * is first free, and `/compact` never mutates or moves a session onto a sibling account.
 *
 * Compaction never moves a session to another account by itself (plan item 7; Otto, 24 Nov 2026: agents call it too,
 * not only the operator). So an account the session only recorded (its harness pin, its last request) that is resting
 * or out of the order is a skip, `account_unavailable`, as idle compaction skips (`run/compact-only.ts`): a named
 * account would skip the order and its cooldowns (`getApiKeyForModel`), and naming none would take a sibling with the
 * whole context uncached.
 *
 * When compaction runs for anything other than a person's own chat (`personsOwnChat !== true`, fail-closed default),
 * each sign-in account's "Let my agents use it" switch (`agents/auth-profiles/agent-use.ts`) is enforced too: an
 * override or recorded account whose switch is off skips with `account_unavailable` rather than lending the account or
 * moving to a sibling, and an unplaced session picks only among accounts agents may use (or skips if none can serve).
 */
export function resolveCompactionAccount(params: {
  cfg: PlayerOneConfig;
  entry: SessionEntry;
  provider: string | undefined;
  agentDir: string;
  /**
   * True only when a person asked directly in their own chat (or on an operator connection). Omitted or false enforces
   * the "Let my agents use it" switch (fail-closed).
   */
  personsOwnChat?: boolean;
}): CompactionAccountDecision {
  const provider = params.provider?.trim() || undefined;
  const personsOwnChat = params.personsOwnChat === true;
  const account = resolveSessionAccount(params.entry, provider);

  if (!account) {
    if (personsOwnChat || !provider) {
      return {};
    }
    try {
      const store = ensureAuthProfileStore(params.agentDir);
      const order = resolveAuthProfileOrder({ cfg: params.cfg, store, provider, routableFor: "chat" });
      if (order.length === 0) {
        return {};
      }
      const allowed = order.filter((profileId) => agentsMayUseAccount(store, profileId));
      if (allowed.length === order.length) {
        return {};
      }
      const candidate = allowed.find((profileId) => !isProfileInCooldown(store, profileId));
      return candidate ? { profileId: candidate } : { skip: "account_unavailable" };
    } catch (error) {
      log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
      return { skip: "account_unavailable" };
    }
  }

  if (account.source === "override-user" || account.source === "override-auto") {
    if (personsOwnChat) {
      return { profileId: account.profileId };
    }
    try {
      const store = ensureAuthProfileStore(params.agentDir);
      return agentsMayUseAccount(store, account.profileId)
        ? { profileId: account.profileId }
        : { skip: "account_unavailable" };
    } catch (error) {
      log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
      return { skip: "account_unavailable" };
    }
  }

  if (!provider) {
    return { skip: "account_unavailable" };
  }

  try {
    const store = ensureAuthProfileStore(params.agentDir);
    const order = resolveAuthProfileOrder({ cfg: params.cfg, store, provider, routableFor: "chat" });
    const allowed = personsOwnChat || agentsMayUseAccount(store, account.profileId);
    return allowed && order.includes(account.profileId) && !isProfileInCooldown(store, account.profileId)
      ? { profileId: account.profileId }
      : { skip: "account_unavailable" };
  } catch (error) {
    log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
    return { skip: "account_unavailable" };
  }
}
