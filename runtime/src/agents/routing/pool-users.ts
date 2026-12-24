/**
 * Shared reader for everything that currently uses an account pool, plus the
 * structured `pool_in_use` refusal shared by `pools.delete` and pool-delete
 * tools.
 *
 * Deleting a pool must refuse while any project, agent, harness binding,
 * non-ended session, live API key, or exclusive account still uses it, rather
 * than silently clearing references or moving work onto Default Pool.
 */

import { harnessDisplayName } from "../../canon/harnesses/index.js";
import { providerAccountSubject } from "../../canon/provider-account-subject.js";
import { loadConfig } from "../../config/config.js";
import { dbListNonEndedSessionsWithPool } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { listLiveApiKeysByPool } from "../../gateway/api-keys-store.js";
import { DEFAULT_PROJECT_ID, getSessionProjectIds, listProjects, type Project } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveAgentName } from "../agent-name.js";
import { accountUseSubject } from "../auth-profiles/account-use-refusal.js";
import { isPoolMembershipCandidate, listPoolMemberCandidates } from "../auth-profiles/pool-members.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { providersStoreAvailable, readProviders } from "../providers/store.js";
import { isPoolFenceSeen } from "./pool-fence-seen.js";
import { type AgentPoolReadResult, listAccountPools, listAgentPools, normalizeAccountPoolId } from "./pools-store.js";
import { resolveSessionPoolChoice, sessionRowPoolInput } from "./session-pool-rule.js";
import { openRoutingStoreHandle } from "./store.js";

export const POOL_IN_USE = "pool_in_use";

export type AccountPoolUserKind = "project" | "agent" | "harness" | "session" | "apiKey" | "account";

export type AccountPoolUser = {
  kind: AccountPoolUserKind;
  id: string;
  name: string;
};

export type PoolInUseRefusal = {
  ok: false;
  code: typeof POOL_IN_USE;
  poolId: string;
  poolName: string;
  users: AccountPoolUser[];
  message: string;
};

const MAX_NAMED_USERS = 5;
const MAX_NAMED_ACCOUNTS = 3;
const HARNESS_POOL_SETTING_PREFIX = "harnessPool:";
const CONFIG_PROFILE_SUFFIX = ":config";

/**
 * Software callers (`isPlatformCallerClient`) may already read projects
 * (`project.list`), agents (`agents.list`), harnesses, API keys
 * (`apikeys.list`), and accounts (`pools.list` / `providers.list`), but are
 * refused cross-session listings (`sessions.list` / `sessions.active`).
 */
const SOFTWARE_CALLER_VISIBLE_KINDS: ReadonlySet<AccountPoolUserKind> = new Set([
  "project",
  "agent",
  "harness",
  "apiKey",
  "account",
]);

function readAuthStoreStrict(): AuthProfileStore {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const loadError = getAuthStoreLoadError();
  if (loadError) {
    throw new Error(`auth profile store unavailable: ${loadError.message}`);
  }
  return store;
}

function readConfiguredProviderIdsStrict(): Set<string> {
  if (!providersStoreAvailable()) {
    throw new Error("providers store unavailable");
  }
  const ids = new Set<string>();
  for (const row of readProviders()) {
    const raw = row.id.trim().toLowerCase();
    if (!raw) {
      continue;
    }
    ids.add(raw);
    ids.add(normalizeProviderIdForAuth(raw));
  }
  const configProviders = loadConfig().models?.providers ?? {};
  for (const providerId of Object.keys(configProviders)) {
    const raw = providerId.trim().toLowerCase();
    if (!raw) {
      continue;
    }
    ids.add(raw);
    ids.add(normalizeProviderIdForAuth(raw));
  }
  return ids;
}

function configProfileProviderPrefix(profileId: string): string | undefined {
  if (!profileId.endsWith(CONFIG_PROFILE_SUFFIX)) {
    return undefined;
  }
  const prefix = profileId.slice(0, -CONFIG_PROFILE_SUFFIX.length).trim().toLowerCase();
  return prefix || undefined;
}

function resolveAgentDisplayName(agentId: string): string {
  try {
    return resolveAgentName({}, agentId).trim() || agentId;
  } catch {
    return agentId;
  }
}

function sessionDisplayName(sessionKey: string, entry: SessionEntry): string {
  return (
    (typeof entry.title === "string" ? entry.title.trim() : "") ||
    (typeof entry.displayName === "string" ? entry.displayName.trim() : "") ||
    (typeof entry.label === "string" ? entry.label.trim() : "") ||
    sessionKey
  );
}

function accountDisplayNameForUser(store: AuthProfileStore | null, profileId: string): string {
  if (store?.profiles?.[profileId]) {
    return accountUseSubject(store, profileId);
  }
  return providerAccountSubject({ profileId });
}

function isMachineProfileId(store: AuthProfileStore | null, profileId: string): boolean {
  return store?.profiles?.[profileId]?.type === "machine";
}

function listHarnessBindingsForPoolStrict(normalizedPoolId: string): AccountPoolUser[] {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const rows = handle.db
    .prepare(`SELECT key, value_json FROM routing_settings WHERE key LIKE 'harnessPool:%' ORDER BY key ASC`)
    .all() as Array<{ key: string; value_json: string }>;
  const out: AccountPoolUser[] = [];
  for (const row of rows) {
    const harnessId = row.key.slice(HARNESS_POOL_SETTING_PREFIX.length).trim();
    if (!harnessId) {
      continue;
    }
    const parsed: unknown = JSON.parse(row.value_json);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { poolId?: unknown }).poolId === "string" &&
      (parsed as { poolId: string }).poolId.trim().toLowerCase() === normalizedPoolId
    ) {
      out.push({
        kind: "harness",
        id: harnessId,
        name: harnessDisplayName(harnessId),
      });
    }
  }
  return out;
}

/**
 * List everything currently using `poolId`, ordered strictly as:
 * projects, agents, harnesses, non-ended sessions, live API keys, and
 * exclusive accounts that deleting the pool would orphan.
 *
 * Propagates store read failures so destructive callers fail closed.
 */
export function listAccountPoolUsers(poolId: string, opts?: { now?: number }): AccountPoolUser[] {
  const normalizedId = normalizeAccountPoolId(poolId);
  const now = opts?.now ?? Date.now();
  const users: AccountPoolUser[] = [];

  // 1. Projects naming this pool as defaultPoolId or in allowedPools (even alongside other pools).
  const projects = listProjects();
  const projectsById = new Map<string, Project>();
  for (const project of projects) {
    projectsById.set(project.id, project);
    const usesDefault = project.defaultPoolId?.trim().toLowerCase() === normalizedId;
    const usesAllowed = project.allowedPools?.some((id) => id.trim().toLowerCase() === normalizedId) === true;
    if (usesDefault || usesAllowed) {
      users.push({
        kind: "project",
        id: project.id,
        name: project.name.trim() || project.id,
      });
    }
  }

  // 2. Agents explicitly assigned to this pool (`agent_pools`).
  const agentPools = listAgentPools();
  for (const [agentId, assignedPoolId] of Object.entries(agentPools)) {
    if (assignedPoolId.trim().toLowerCase() === normalizedId) {
      users.push({
        kind: "agent",
        id: agentId,
        name: resolveAgentDisplayName(agentId),
      });
    }
  }

  // 3. Harness bindings (`routing_settings` `harnessPool:<h>.poolId`).
  users.push(...listHarnessBindingsForPoolStrict(normalizedId));

  // 4. Non-ended sessions that carry this pool on their own row and settle on it.
  // Sessions without their own `poolId` only reach the pool through their project
  // or agent, which are already listed above.
  const activeSessions = dbListNonEndedSessionsWithPool(normalizedId);
  if (activeSessions === null) {
    throw new Error("sessions store unavailable");
  }
  if (activeSessions.length > 0) {
    const sessionProjects = getSessionProjectIds(activeSessions.map((row) => row.sessionKey));
    const readProjectPoolPolicyStrict = (projectId: string) => {
      const project = projectsById.get(projectId);
      if (!project) {
        return { status: "absent" as const };
      }
      return {
        status: "present" as const,
        ...(project.defaultPoolId ? { defaultPoolId: project.defaultPoolId } : {}),
        ...(project.allowedPools && project.allowedPools.length > 0 ? { allowedPools: project.allowedPools } : {}),
      };
    };
    const readAgentPoolStrict = (agentId: string): AgentPoolReadResult => {
      const assigned = agentPools[agentId.trim().toLowerCase()]?.trim();
      return assigned ? { status: "present", poolId: assigned } : { status: "absent" };
    };
    const seenSessions = new Set<string>();
    for (const { namespace, sessionKey, entry } of activeSessions) {
      if (seenSessions.has(sessionKey)) {
        continue;
      }
      seenSessions.add(sessionKey);
      const agentId = resolveAgentIdFromSessionKey(sessionKey) || namespace;
      const projectId = sessionProjects.get(sessionKey) ?? DEFAULT_PROJECT_ID;
      const choice = resolveSessionPoolChoice(
        {
          ...sessionRowPoolInput(entry),
          agentId,
          projectId,
        },
        {
          readProjectPoolPolicyStrict,
          readAgentPoolStrict,
          isPoolFenceSeen,
        },
      );
      if (choice.kind === "selected" && choice.poolId === normalizedId) {
        users.push({
          kind: "session",
          id: sessionKey,
          name: sessionDisplayName(sessionKey, entry),
        });
      }
    }
  }

  // 5. Live non-seat API keys bound to this pool.
  const boundKeys = listLiveApiKeysByPool(normalizedId, now);
  for (const key of boundKeys) {
    users.push({
      kind: "apiKey",
      id: key.id,
      name: key.name.trim() || key.id,
    });
  }

  // 6. Accounts in this pool and in no other pool (deleting would orphan them).
  // Count every exclusive id in `accountOrder` that is either in the auth store
  // (any eligibility, except `type: "machine"` and non-pool infrastructure/router
  // connections) or a `<provider>:config` row in `providers.db` / config (including
  // switched-off providers), plus current pool-member candidates. Fails closed when
  // the auth store, providers store, or config cannot be read.
  const pools = listAccountPools();
  const targetPool = pools.find((pool) => pool.id === normalizedId);
  if (targetPool && targetPool.accountOrder.length > 0) {
    const inOtherPools = new Set<string>();
    for (const pool of pools) {
      if (pool.id === normalizedId) {
        continue;
      }
      for (const profileId of pool.accountOrder) {
        inOtherPools.add(profileId);
      }
    }
    const exclusiveProfileIds = targetPool.accountOrder.filter((profileId) => !inOtherPools.has(profileId));
    if (exclusiveProfileIds.length > 0) {
      const store = readAuthStoreStrict();
      const hasConfigExclusive = exclusiveProfileIds.some((id) => configProfileProviderPrefix(id) !== undefined);
      const configuredProviderIds = hasConfigExclusive ? readConfiguredProviderIdsStrict() : undefined;
      const candidateIds = new Set<string>();
      for (const candidate of listPoolMemberCandidates({ store })) {
        if (!isMachineProfileId(store, candidate.id)) {
          candidateIds.add(candidate.id);
        }
      }
      for (const profileId of exclusiveProfileIds) {
        const storedCred = store.profiles?.[profileId];
        if (storedCred) {
          if (isPoolMembershipCandidate(store, profileId)) {
            users.push({
              kind: "account",
              id: profileId,
              name: accountDisplayNameForUser(store, profileId),
            });
          }
          continue;
        }
        const configProvider = configProfileProviderPrefix(profileId);
        if (
          configProvider &&
          (configuredProviderIds?.has(configProvider) ||
            configuredProviderIds?.has(normalizeProviderIdForAuth(configProvider)) ||
            candidateIds.has(profileId))
        ) {
          users.push({
            kind: "account",
            id: profileId,
            name: accountDisplayNameForUser(store, profileId),
          });
          continue;
        }
        if (candidateIds.has(profileId)) {
          users.push({
            kind: "account",
            id: profileId,
            name: accountDisplayNameForUser(store, profileId),
          });
        }
      }
    }
  }

  return users;
}

function formatAccountOnlySentences(accounts: readonly Pick<AccountPoolUser, "name">[]): string[] {
  if (accounts.length === 0) {
    return [];
  }
  const shown = accounts.slice(0, MAX_NAMED_ACCOUNTS);
  const sentences = shown.map(
    (account) => `${account.name} is only in this pool: add it to another pool or disconnect it first.`,
  );
  const more = accounts.length - shown.length;
  if (more > 0) {
    sentences.push(`and ${more} more ${more === 1 ? "account is" : "accounts are"} only in this pool.`);
  }
  return sentences;
}

function formatNonAccountSummary(
  nonAccountUsers: readonly Pick<AccountPoolUser, "kind" | "name">[],
  redactForSoftwareCaller: boolean,
): string {
  if (!redactForSoftwareCaller) {
    const shown = nonAccountUsers.slice(0, MAX_NAMED_USERS).map((user) => user.name);
    const more = nonAccountUsers.length - shown.length;
    return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
  }

  const visibleNonAccounts = nonAccountUsers.filter((user) => SOFTWARE_CALLER_VISIBLE_KINDS.has(user.kind));
  const hiddenSessionCount = nonAccountUsers.length - visibleNonAccounts.length;
  if (visibleNonAccounts.length >= MAX_NAMED_USERS) {
    const shown = visibleNonAccounts.slice(0, MAX_NAMED_USERS).map((user) => user.name);
    const more = nonAccountUsers.length - shown.length;
    return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
  }
  if (hiddenSessionCount > 0) {
    const sessionLabel = hiddenSessionCount === 1 ? "1 session" : `${hiddenSessionCount} sessions`;
    return [...visibleNonAccounts.map((user) => user.name), sessionLabel].join(", ");
  }
  return visibleNonAccounts.map((user) => user.name).join(", ");
}

/**
 * Format the `pool_in_use` refusal message:
 * - Non-account users (projects, agents, harnesses, sessions, API keys) appear
 *   in `<pool name> is still used by <names>. Move them to another pool first.`
 *   capped at 5 with `and N more`.
 * - Orphaned accounts each get `<Account> is only in this pool: add it to
 *   another pool or disconnect it first.`, capped at 3 with `and N more
 *   accounts are only in this pool.`.
 * - When only accounts block deletion, only the account sentences appear.
 */
export function formatPoolInUseMessage(
  poolName: string,
  users: readonly Pick<AccountPoolUser, "kind" | "name">[],
  opts?: { redactForSoftwareCaller?: boolean },
): string {
  const nonAccountUsers = users.filter((user) => user.kind !== "account");
  const accountUsers = users.filter((user) => user.kind === "account");
  const parts: string[] = [];

  if (nonAccountUsers.length > 0) {
    const summary = formatNonAccountSummary(nonAccountUsers, opts?.redactForSoftwareCaller === true);
    parts.push(`${poolName} is still used by ${summary}. Move them to another pool first.`);
  }
  parts.push(...formatAccountOnlySentences(accountUsers));
  return parts.join(" ");
}

/**
 * Build the exact `pool_in_use` refusal payload. Software callers get `users`
 * limited to kinds they may already see (projects, agents, harnesses, API keys,
 * accounts) and never see other callers' session titles or keys in `users` or
 * `message`.
 */
export function buildPoolInUseRefusal(params: {
  poolId: string;
  poolName: string;
  users: readonly AccountPoolUser[];
  redactForSoftwareCaller?: boolean;
}): PoolInUseRefusal {
  const { poolId, poolName, users, redactForSoftwareCaller } = params;
  const visibleUsers = redactForSoftwareCaller
    ? users
        .filter((user) => SOFTWARE_CALLER_VISIBLE_KINDS.has(user.kind))
        .map((user) => ({ kind: user.kind, id: user.id, name: user.name }))
    : users.map((user) => ({ kind: user.kind, id: user.id, name: user.name }));

  return {
    ok: false,
    code: POOL_IN_USE,
    poolId,
    poolName,
    users: visibleUsers,
    message: formatPoolInUseMessage(poolName, users, { redactForSoftwareCaller }),
  };
}
