/**
 * One harness's pool as the Admin Harnesses page reads it (`harnesses.pool.get`): the routing rule the pool reads, the
 * accounts of each provider the harness's models come from with where each stands, and the harness's live sessions with
 * the account each is on.
 *
 * Nothing here is stored: the rule is the routing table's (`limit-option.ts` finds it the way the endpoint does), the
 * accounts are the pool's own reading (`standing.ts`), the account a session is on is the pool's sticky memory
 * (`sticky.ts`, by the session's seat keys), and the sessions are the rows with an `acp` block. The page writes the rule
 * through `routing.set`; the accounts are Admin, Accounts' to place.
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessProviderOf } from "../../agents/harness-model.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "../../agents/model-selection.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionAcpWaiting, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { findHarnessRule } from "./limit-option.js";
import { readPoolStanding, type PoolAccount } from "./standing.js";
import { stickyAccountOf } from "./sticky.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessPoolAccount = PoolAccount & {
  /** The account's own name, as Admin, Accounts shows it. */
  label?: string;
};

export type HarnessPoolProvider = { provider: string; accounts: HarnessPoolAccount[] };

export type HarnessPoolSession = {
  sessionKey: string;
  label?: string;
  state: SessionAcpMeta["state"];
  mode: SessionAcpMeta["mode"];
  /** A turn is running in this gateway now; `running` without one is a turn that was cut off. */
  liveTurn: boolean;
  halted?: true;
  lastActivityAt: number;
  /** The account each provider's pool has the session on; empty until its key is served (and after a restart). */
  accounts: Array<{ provider: string; profileId: string }>;
  /** Set while the session waits for an account to return (`acp.waiting`). */
  waiting?: SessionAcpWaiting;
};

export type HarnessPoolView = {
  harness: string;
  /** The routing scope the harness's rule names: `harness:<name>`. */
  scope: string;
  /** The rule the pool reads, as stored (`use`, `onLimit`, `enabled`, ...); null when the harness has none. */
  rule: RoutingRule | null;
  /** What the harness does at a limit: the rule's `onLimit`, or the default. */
  onLimit: RoutingOnLimit;
  pools: HarnessPoolProvider[];
  sessions: HarnessPoolSession[];
  now: number;
};

export type HarnessPoolViewDeps = {
  cfg?: PlayerOneConfig;
  now: number;
  store: () => AuthProfileStore;
  findRule: (harness: string) => RoutingRule | undefined;
  /** The chain entries a rule's `use` names (`listRefModels`: inline models, or a named list's). */
  ruleModels: (rule: RoutingRule) => string[];
  /** The provider a chain entry's model is served by, read as the router reads it; undefined when it reads as none. */
  providerOfEntry: (entry: string) => string | undefined;
  /** Every session row with an `acp` block, trashed chats left out. */
  sessions: () => Promise<Array<{ sessionKey: string; entry: SessionEntry; acp: SessionAcpMeta }>>;
  seatKeysOf: (sessionKey: string) => string[];
  hasLiveTurn: (sessionKey: string) => boolean;
};

export function defaultHarnessPoolViewDeps(
  cfg: PlayerOneConfig,
  rest: Pick<HarnessPoolViewDeps, "sessions" | "seatKeysOf" | "hasLiveTurn">,
): HarnessPoolViewDeps {
  return {
    cfg,
    now: Date.now(),
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    findRule: (harness) => findHarnessRule(harness, cfg),
    ruleModels: (rule) => listRefModels(readRoutingTable(), rule.use),
    providerOfEntry: providerReader(cfg),
    ...rest,
  };
}

/** A chain entry's provider, parsed as the router's compiler parses it: the level off, then bare ids and aliases. */
function providerReader(cfg: PlayerOneConfig): (entry: string) => string | undefined {
  let aliasIndex: ReturnType<typeof buildModelAliasIndex> | undefined;
  return (entry) => {
    aliasIndex ??= buildModelAliasIndex({ cfg });
    const parsed = splitTrailingThinkingLevel(entry);
    const resolved =
      parsed.invalidThinking === undefined ? resolveModelRefFromString({ raw: parsed.ref, aliasIndex }) : null;
    return resolved ? normalizeProviderId(resolved.ref.provider) : undefined;
  };
}

/**
 * The providers whose pools serve the harness: its rule's models' providers in chain order (a `{ role, provider }`
 * rule names its provider), else the harness's own.
 */
function poolProviders(harness: string, rule: RoutingRule | undefined, deps: HarnessPoolViewDeps): string[] {
  const providers: string[] = [];
  const add = (provider: string | undefined) => {
    if (provider && !providers.includes(provider)) {
      providers.push(provider);
    }
  };
  for (const entry of rule ? deps.ruleModels(rule) : []) {
    add(deps.providerOfEntry(entry));
  }
  if (rule && "role" in rule.use && rule.use.provider) {
    add(normalizeProviderId(rule.use.provider));
  }
  if (providers.length === 0) {
    add(harnessProviderOf(harness));
  }
  return providers;
}

/** Read one part of the view; a part that cannot be read is left empty, and the rest of the page still shows. */
function readOr<T>(part: string, harness: string, fallback: T, read: () => T): T {
  try {
    return read();
  } catch (error) {
    log.warn(`evt=harness-pool-view-part-unread harness=${harness} part=${part} error=${String(error)}`);
    return fallback;
  }
}

export async function readHarnessPoolView(harness: string, deps: HarnessPoolViewDeps): Promise<HarnessPoolView> {
  const rule = readOr("rule", harness, undefined, () => deps.findRule(harness));
  const providers = poolProviders(harness, rule, deps);
  const store = readOr("accounts", harness, undefined, () => deps.store());
  const pools = providers.map((provider) => ({
    provider,
    accounts: store
      ? readOr("accounts", harness, [], () =>
          readPoolStanding({ store, provider, cfg: deps.cfg, now: deps.now }).accounts.map((account) => {
            const label = authProfileDisplayName(store.profiles[account.profileId]);
            return label ? { ...account, label } : account;
          }),
        )
      : [],
  }));
  const rows = (await deps.sessions()).filter(({ acp }) => acp.agent?.trim().toLowerCase() === harness);
  const sessions = rows
    .map(({ sessionKey, entry, acp }): HarnessPoolSession => {
      const keys = readOr("seat-keys", harness, [], () => deps.seatKeysOf(sessionKey));
      // An account that left the pool is not one the session is on: the pool drops it on the key's next request.
      const accounts = pools.flatMap(({ provider, accounts: inPool }) => {
        const profileId = keys
          .map((keyId) => stickyAccountOf(keyId, provider))
          .find((id) => id !== undefined && inPool.some((account) => account.profileId === id));
        return profileId ? [{ provider, profileId }] : [];
      });
      const waiting = harnessWaitOf(sessionKey, acp);
      return {
        sessionKey,
        ...(entry.label ? { label: entry.label } : {}),
        state: acp.state,
        mode: acp.mode,
        liveTurn: deps.hasLiveTurn(sessionKey),
        ...(typeof entry.haltedAt === "number" ? { halted: true as const } : {}),
        lastActivityAt: acp.lastActivityAt,
        accounts,
        ...(waiting ? { waiting: { until: waiting.until, since: waiting.since, reason: waiting.reason } } : {}),
      };
    })
    .toSorted((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    harness,
    scope: `harness:${harness}`,
    rule: rule ?? null,
    onLimit: rule?.onLimit ?? DEFAULT_ON_LIMIT,
    pools,
    sessions,
    now: deps.now,
  };
}
