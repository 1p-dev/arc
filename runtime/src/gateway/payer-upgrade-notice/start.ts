/** Tells the operator once per install, in one Inbox entry, which chats and calls another pool or account pays for since an update. */

import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { resolveAgentName } from "../../agents/agent-name.js";
import { isRegisteredAgentId } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
} from "../../agents/routing/pools-store.js";
import { rowPoolInheritedFromOperator } from "../../agents/routing/session-pool-rule.js";
import { openRoutingStoreHandle } from "../../agents/routing/store.js";
import { harnessDefinitionOf, isEndpointRoutedHarness, isHarnessId } from "../../canon/harnesses/index.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { runPeriodicTask } from "../../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { markOneTimeChecksDone } from "../../migrations/index.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { INHERITED_POOL_MARK_SINCE_META_KEY } from "../../player-one-db/schema.js";
import { DEFAULT_PROJECT_ID, type ProjectPoolBinding, readSessionProjectIdStrict } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { starterKeyOf } from "../../sessions/session-lineage.js";
import { resolveEffectiveHarnessPool } from "../harness-pool/effective-pool.js";
import { readAccountPart } from "./account-part.js";
import { type ChatRef, walkChats } from "./chat-walk.js";
import { readPhoneLinePart } from "./phone-line-part.js";
import {
  type HelperChange,
  helperChange,
  type OtherProjectHelperChange,
  otherProjectHelperChange,
  type PoolChange,
  poolChange,
  type PoolSettings,
} from "./pool-changes.js";
import { retireLinesOfOpenEntries } from "./retired-lines.js";
import { readStaysPart } from "./stays-part.js";
import { accountsBillingIn, whatStaysText } from "./what-stays.js";
import {
  dayText,
  type EntryText,
  otherProjectHelpersText,
  type PayerNames,
  type Payers,
  payerUpgradeText,
  SHOWN,
} from "./wording.js";

const log = createSubsystemLogger("gateway/payer-upgrade-notice");
const FIRST_DELAY_MS = 90_000;
const OWN_LIST = "own-list:";

export type PayerUpgradeDeps = {
  cfg: PlayerOneConfig;
  raise: (entry: EntryText, dedupeKey: string) => Promise<void>;
  isStopped?: () => boolean;
};

class UnreadableHarness extends Error {}

const readMeta = (key: string): string | undefined =>
  (
    getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined
  )?.value;

function readProjects(unread: Set<string>): { projects: Map<string, ProjectPoolBinding>; skipped: Set<string> } {
  type Row = { id: string; name: string; default_pool_id: string | null; allowed_pools_json: string | null };
  const rows = getPlayerOneDb()
    .prepare("SELECT id, name, default_pool_id, allowed_pools_json FROM projects ORDER BY id ASC")
    .all() as Row[];
  const projects = new Map<string, ProjectPoolBinding>();
  const skipped = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim() || row.id;
    try {
      const raw: unknown = row.allowed_pools_json ? JSON.parse(row.allowed_pools_json) : undefined;
      if (raw !== undefined && !Array.isArray(raw)) {
        throw new Error("invalid allowed_pools_json");
      }
      const allowedPools = raw
        ?.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase());
      const defaultPoolId = row.default_pool_id?.trim().toLowerCase() || undefined;
      projects.set(row.id, {
        id: row.id,
        name,
        ...(defaultPoolId ? { defaultPoolId } : {}),
        ...(allowedPools?.length ? { allowedPools } : {}),
      });
    } catch {
      skipped.add(row.id);
      unread.add(`Project **${name}**: pool settings couldn't be read.`);
    }
  }
  return { projects, skipped };
}

function readSettings(cfg: PlayerOneConfig, since: string, unread: Set<string>) {
  const { projects, skipped } = readProjects(unread);
  const routing = openRoutingStoreHandle();
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  if (!routing || getAuthStoreLoadError()) {
    throw new Error("projects, pools or accounts can't be read");
  }
  type AgentPoolRow = { agent_id: string; pool_id: string; updated_at: number };
  const bound = routing.stmt("SELECT agent_id, pool_id, updated_at FROM agent_pools").all() as AgentPoolRow[];
  const agents = bound.filter((row) => isRegisteredAgentId(cfg, row.agent_id));
  const edited = getPlayerOneDb().prepare("SELECT id FROM projects WHERE updated_at > ?").all(since);
  const fallbacks = new Map<string, string>();
  const unreadHarnesses = new Set<string>();
  const settings: PoolSettings = {
    projects,
    agentPools: new Map(agents.map((row) => [row.agent_id, row.pool_id])),
    agentsSetSince: new Set(agents.filter((row) => row.updated_at > Date.parse(since)).map((row) => row.agent_id)),
    projectsEditedSince: new Set((edited as Array<{ id: string }>).map((row) => row.id)),
    harnessFallback: (harness) => {
      if (unreadHarnesses.has(harness)) {
        throw new UnreadableHarness(harness);
      }
      let poolId = fallbacks.get(harness);
      if (poolId === undefined) {
        const pool = resolveEffectiveHarnessPool({ harness, store, cfg });
        if (pool.unreadable) {
          const label = harnessDefinitionOf(harness)?.displayName ?? harness;
          unread.add(`Harness **${label}**: pool settings couldn't be read.`);
          unreadHarnesses.add(harness);
          throw new UnreadableHarness(harness);
        }
        poolId = pool.source === "legacy" ? `${OWN_LIST}${harness}` : pool.poolId;
        fallbacks.set(harness, poolId);
      }
      return poolId;
    },
  };
  return { settings, skipped };
}

type ChatChange = { pool?: PoolChange; helper?: HelperChange };

function readChatChange(ref: ChatRef, agentId: string, entry: SessionEntry, settings: PoolSettings): ChatChange {
  const { poolId, poolAssignedBy, poolInheritedFromOperator, acp, importedAt, poolInheritedAt } = entry;
  const harness = acp?.agent?.trim().toLowerCase();
  const ownSignIn = (acp || isAcpSessionKey(ref.sessionKey)) && !isEndpointRoutedHarness(harness);
  if (ownSignIn || importedAt !== undefined || poolInheritedAt !== undefined) {
    return {};
  }
  const chat = { agentId, projectId: ref.projectId, harness, poolId, poolAssignedBy, poolInheritedFromOperator };
  const starter = starterKeyOf(entry);
  const helper = starter ? helperChange(chat, resolveAgentIdFromSessionKey(starter), settings) : undefined;
  try {
    return { pool: poolChange(chat, settings), helper };
  } catch (error) {
    if (error instanceof UnreadableHarness) {
      return { helper };
    }
    throw error;
  }
}

function namesFor(cfg: PlayerOneConfig, settings: PoolSettings): PayerNames {
  const pools = new Map(listAccountPools().map((pool) => [pool.id, pool.name]));
  const isPool = (id: string) => !id.startsWith(OWN_LIST);
  const ownList = (id: string) => `${harnessDefinitionOf(id.slice(OWN_LIST.length))?.displayName}'s own account list`;
  const poolName = (id: string) => pools.get(id) ?? (id === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : id);
  return {
    agent: (id) => resolveAgentName(cfg, id),
    project: (id) => settings.projects.get(id)?.name ?? id,
    pool: (id) => (isPool(id) ? poolName(id) : ownList(id)),
    agentPool: (id) => settings.agentPools.get(id),
    isPool,
  };
}

/** The harness whose own pool settings count for an agent's chats on `harness`; `arc` for an ordinary agent. */
const poolHarnessOf = (agentId: string, harness: string | undefined) =>
  getAgentHarness(agentId)?.harness ?? (isHarnessId(agentId) ? harness : "arc");

/** By pool, the coding harnesses whose own yes to an account counts there. */
type HarnessYes = Map<string, Set<string>>;

function noteHarnessYes(yes: HarnessYes, poolId: string, agentId: string, harness: string | undefined): void {
  if (harness && poolHarnessOf(agentId, harness) === harness) {
    yes.set(poolId, (yes.get(poolId) ?? new Set<string>()).add(harness));
  }
}

/** What can add to a bill in the pools chats and helpers pay from now. */
function payersOf(changes: readonly { now: string }[], harnessYes: HarnessYes, say: PayerNames): Payers {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const pools = listAccountPools();
  const now = [...new Set(changes.map((change) => change.now))];
  return {
    billing: now.flatMap((id) => accountsBillingIn(id, harnessYes.get(id) ?? [], pools, store)),
    ownLists: now.filter((id) => !say.isPool(id)).map(say.pool),
  };
}

async function readPoolPart(deps: PayerUpgradeDeps): Promise<EntryText | undefined> {
  const since = readMeta(INHERITED_POOL_MARK_SINCE_META_KEY);
  if (!since) {
    return undefined;
  }
  const unread = new Set<string>();
  const { settings, skipped } = readSettings(deps.cfg, since, unread);
  const say = namesFor(deps.cfg, settings);
  const found = new Map<string, ChatChange>();
  const harnessYes: HarnessYes = new Map();
  const withPools = new Set(
    [...settings.projects.values()].filter((p) => p.defaultPoolId || p.allowedPools).map((p) => p.id),
  );
  const anyAgentPool = settings.agentPools.size > 0;
  if (withPools.size > 0 || anyAgentPool) {
    const wanted = (ref: ChatRef) =>
      !skipped.has(ref.projectId) && (withPools.has(ref.projectId) || (anyAgentPool && ref.depth > 0));
    const onUnreadable = (id: string) => unread.add(`Agent **${say.agent(id)}**: chat store couldn't be read.`);
    await walkChats({ ...deps, before: since, wanted, onUnreadable }, (ref, agentId, entry) => {
      const change = readChatChange(ref, agentId, entry, settings);
      found.set(JSON.stringify(change), change);
      if (change.pool) {
        noteHarnessYes(harnessYes, change.pool.now, agentId, entry.acp?.agent?.trim().toLowerCase());
      }
    });
  }
  const pools = [...found.values()].flatMap(({ pool }) => pool ?? []);
  const helpers = [...found.values()].flatMap(({ helper }) => helper ?? []);
  if (pools.length + helpers.length > SHOWN) {
    const all = [...pools, ...helpers].map(
      (c) => `${"harness" in c ? "" : "helper:"}${c.agentId}@${c.projectId}:${c.before}->${c.now}`,
    );
    log.info(`evt=payer-upgrade-all-changes count=${all.length} changes=${all.join(",")}`);
  }
  const text = payerUpgradeText({ pools, helpers, unread: [...unread], since: dayText(since) }, say);
  return text && { ...text, payers: payersOf([...pools, ...helpers], harnessYes, say) };
}

const POOLS_KEY = "payer_upgrade_checked:pools";
const FIRST_LOOK_KEY = "payer_upgrade_first_look";

/** The parts' deps, with the day this install updated to the release whose changes they tell of. */
type PartDeps = PayerUpgradeDeps & { updatedOn: string };

/**
 * The first look runs right after the update. It is kept, so that a look that failed gives the same day at the next
 * start. The pools' part has its own time: an earlier release may have brought that change. A part that a later
 * release adds needs a day of its own too.
 */
function firstLookDay(): string {
  if (readMeta(FIRST_LOOK_KEY) === undefined) {
    markOneTimeChecksDone(getPlayerOneDb(), [FIRST_LOOK_KEY]);
  }
  return dayText(readMeta(FIRST_LOOK_KEY) ?? new Date().toISOString());
}

/** Older helpers whose starter is in another project and can still be read. Looked at on every install. */
async function readOtherProjectHelpers(deps: PartDeps): Promise<EntryText | undefined> {
  if (!listAccountPools().some((pool) => pool.id !== DEFAULT_ACCOUNT_POOL_ID)) {
    return undefined;
  }
  const before = new Date().toISOString();
  const unread = new Set<string>();
  const { settings, skipped } = readSettings(deps.cfg, before, unread);
  if (readMeta(POOLS_KEY) === undefined) {
    // The pools' part is in the same entry and names these projects.
    unread.clear();
  }
  const say = namesFor(deps.cfg, settings);
  const onUnreadable = (id: string) => unread.add(`Agent **${say.agent(id)}**: chat store couldn't be read.`);
  const found = new Map<string, OtherProjectHelperChange>();
  const harnessYes: HarnessYes = new Map();
  const wanted = (ref: ChatRef) => ref.depth > 0 && !skipped.has(ref.projectId);
  await walkChats({ ...deps, before, wanted, onUnreadable }, ({ sessionKey, projectId }, agentId, entry) => {
    const { poolId, poolAssignedBy, poolInheritedFromOperator, acp, importedAt } = entry;
    const harness = acp?.agent?.trim().toLowerCase();
    const starterKey = starterKeyOf(entry);
    const ownSignIn = (acp || isAcpSessionKey(sessionKey)) && !isEndpointRoutedHarness(harness);
    if (!starterKey || poolAssignedBy !== "inherited" || ownSignIn || importedAt !== undefined) {
      return;
    }
    const starterAgent = resolveAgentIdFromSessionKey(starterKey);
    if (!isRegisteredAgentId(deps.cfg, starterAgent)) {
      return;
    }
    const store = resolveStorePath(deps.cfg.session?.store, { agentId: starterAgent });
    const read = SessionStore.getStrict(store, starterKey);
    if (read.state === "unavailable") {
      onUnreadable(starterAgent);
    }
    // A deleted chat's project is gone with it, so nothing shows that it was in another one.
    if (read.state !== "found") {
      return;
    }
    const starter = {
      agentId: starterAgent,
      projectId: readSessionProjectIdStrict(starterKey) ?? DEFAULT_PROJECT_ID,
      poolId: read.entry.poolCoversChildren === false ? undefined : read.entry.poolId,
      picked: read.entry.poolAssignedBy === "operator" || rowPoolInheritedFromOperator(read.entry),
    };
    const poolHarness = poolHarnessOf(agentId, harness);
    const helper = { agentId, projectId, harness, poolHarness, poolId, poolAssignedBy, poolInheritedFromOperator };
    try {
      const change = otherProjectHelperChange(helper, starter, settings);
      if (change) {
        found.set(JSON.stringify(change), change);
        noteHarnessYes(harnessYes, change.now, agentId, harness);
      }
    } catch (error) {
      if (!(error instanceof UnreadableHarness)) {
        throw error;
      }
    }
  });
  const changes = [...found.values()];
  if (changes.length > SHOWN) {
    const all = changes.map((c) => `${c.agentId}@${c.projectId}:${c.before}->${c.now}`);
    log.info(`evt=payer-upgrade-other-project-helpers count=${all.length} changes=${all.join(",")}`);
  }
  const text = otherProjectHelpersText(changes, deps.updatedOn, [...unread], say);
  return text && { ...text, payers: payersOf(changes, harnessYes, say) };
}

const PARTS = [
  { key: POOLS_KEY, read: readPoolPart },
  { key: "payer_upgrade_checked:other-project-helpers", read: readOtherProjectHelpers },
  { key: "payer_upgrade_checked:accounts", read: readAccountPart },
  { key: "payer_upgrade_checked:chat-stays", read: readStaysPart },
  { key: "payer_upgrade_checked:phone-line", read: readPhoneLinePart },
];

const entryKey = (parts: readonly { key: string }[]): string => parts.map(({ key }) => key).join("+");

/** The keys an entry can have: without the parts told before it, or the ones a later release added at the end. */
const ENTRY_KEYS = PARTS.flatMap((_, from) =>
  PARTS.slice(from).map((_, more) => entryKey(PARTS.slice(from, from + more + 1))),
);

/** The title of the entry: who pays from the start, else what its last part tells. */
function leadOf(entries: readonly EntryText[]): EntryText | undefined {
  const told = entries.filter((entry) => !entry.onlyUnread);
  return told.find(({ question }) => question === "An update changed who pays") ?? told.at(-1) ?? entries[0];
}

export async function checkPayersOnce(deps: PayerUpgradeDeps): Promise<void> {
  const due = PARTS.filter(({ key }) => readMeta(key) === undefined);
  if (due.length === 0) {
    return;
  }
  const partDeps: PartDeps = { ...deps, updatedOn: firstLookDay() };
  const entries: EntryText[] = [];
  for (const part of due) {
    entries.push(...[await part.read(partDeps)].flatMap((entry) => entry ?? []));
  }
  if (deps.isStopped?.()) {
    return;
  }
  const keys = due.map(({ key }) => key);
  const lead = leadOf(entries);
  if (lead) {
    const stays = whatStaysText(entries, ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }));
    const texts = entries.map((entry) => entry.context);
    // A step is true only of its own part, so it stands right after it.
    const told = entries.flatMap(({ context: text, step }) =>
      step && !texts.some((other) => other.includes(step)) ? [text, step] : [text],
    );
    const context = [...told, ...(stays ? [stays] : [])].join("\n\n");
    await deps.raise({ question: lead.question, context }, entryKey(due));
  }
  markOneTimeChecksDone(getPlayerOneDb(), keys);
  log.info(`evt=payer-upgrade-checked parts=${keys.join("+")} told=${entries.length}`);
}

const raiseInboxEntry: PayerUpgradeDeps["raise"] = async (entry, dedupeKey) => {
  const { askOperator, markOperatorNoticesRead } = await import("../../channels/operator/registry.js");
  const source = { kind: "system" as const, id: "account-pools", label: "Account pools" };
  const asked = await askOperator({ ...entry, source, expectReply: false, dedupeKey });
  if (!asked.deduplicated) {
    markOperatorNoticesRead([asked.requestId], { unread: true });
  }
};

export function startPayerUpgradeNotice(): () => void {
  let stopped = false;
  const failed = (error: unknown) => log.warn(`evt=payer-upgrade-check-failed error=${String(error)}`);
  const look = async () => {
    await retireLinesOfOpenEntries(ENTRY_KEYS).catch(failed);
    await checkPayersOnce({ cfg: loadConfig(), raise: raiseInboxEntry, isStopped: () => stopped });
  };
  const timer = setTimeout(() => void runPeriodicTask("payer-upgrade-notice", look, failed), FIRST_DELAY_MS);
  timer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
