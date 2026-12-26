/**
 * The entry's part on the voice-call plugin's phone line: a line pays from the account pool it names, else from the pool
 * of the project its call's chat is in (`voice/phone-line-project.ts`), and so do the helpers its calls start. Before,
 * a named pool paid for replies only, and one that doesn't exist left calls to the Default Pool. Reads only.
 *
 * Told only where another pool paid before, on a line whose calls an Arc account pays for: one on Twilio with streaming
 * on. Any other line speaks in the carrier's own voice and answers nobody by itself.
 */

import { isImportedAgentEntry, resolveAgentName } from "../../agents/agent-name.js";
import { isRegisteredAgentId, listAgentEntries, listAgentIds } from "../../agents/agent-scope.js";
import { storedProfileCanBill } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
  listAgentPools,
} from "../../agents/routing/pools-store.js";
import { openRoutingStoreHandle } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { sessionsDbReady } from "../../config/sessions/sessions-db.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "../../plugins/config-state.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readProjectLinePool } from "../../voice/phone-line-project.js";
import { phoneLineListeningAccounts } from "../../voice/phone-line-voice.js";
import { type CallChat, readCallChats } from "./phone-line-chats.js";
import { type CallHelperChange, callHelperChanges, mergeHelperChanges } from "./phone-line-helpers.js";
import { type LineChange, missingPoolText, phoneLineText } from "./phone-line-wording.js";
import { accountsBillingIn } from "./what-stays.js";
import type { EntryText } from "./wording.js";

const PLUGIN_ID = "voice-call";
/** What the plugin listens on (its webhook). */
const LISTENING_PROVIDER = "openai";

/** `poolId`: the pool the line names. */
type PayingLine = { number: string; takesCalls: boolean; poolId?: string };

type PartDeps = { cfg: PlayerOneConfig; isStopped?: () => boolean; updatedOn: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim() || undefined : undefined;

/** The plugin's line, when Arc accounts pay for its calls. */
function readPayingLine(cfg: PlayerOneConfig): PayingLine | undefined {
  const { enabled } = resolveEffectiveEnableState({
    id: PLUGIN_ID,
    origin: "bundled",
    config: normalizePluginsConfig(cfg.plugins),
    rootConfig: cfg,
  });
  const config: unknown = cfg.plugins?.entries?.[PLUGIN_ID]?.config;
  if (!enabled || !isRecord(config) || config.enabled === false) {
    return undefined;
  }
  const streams = isRecord(config.streaming) && config.streaming.enabled === true;
  const number = textOf(config.fromNumber) ?? (isRecord(config.twilio) ? textOf(config.twilio.from) : undefined);
  if (config.provider !== "twilio" || !streams || !number) {
    return undefined;
  }
  const policy = textOf(config.inboundPolicy);
  const poolId = textOf(config.responsePoolId)?.toLowerCase();
  return { number, takesCalls: policy !== undefined && policy !== "disabled", ...(poolId ? { poolId } : {}) };
}

/** One agent with no pool of its own that a call can start a helper of, besides the calls' agent; all are paid alike. */
function findAgentWithoutPool(
  cfg: PlayerOneConfig,
  callsAgentId: string,
  agentPools: Readonly<Record<string, string>>,
): string | undefined {
  // Another instance pays for the agents it shares with this one.
  const imported = new Set(
    listAgentEntries(cfg)
      .filter(isImportedAgentEntry)
      .map((entry) => entry.id),
  );
  return listAgentIds(cfg).find(
    (id) => id !== callsAgentId && !agentPools[id] && !isEngramAgentId(id) && !imported.has(id),
  );
}

function readChanges(cfg: PlayerOneConfig, chats: CallChat[], line: PayingLine, unread: Set<string>): LineChange[] {
  const agentId = resolveAgentIdFromSessionKey(`voice:${line.number}`);
  // The pool of a deleted agent may still be stored, and no helper runs as that agent.
  const agentPools = Object.fromEntries(
    Object.entries(listAgentPools()).filter(([id]) => id === agentId || isRegisteredAgentId(cfg, id)),
  );
  const agentWithoutPool = findAgentWithoutPool(cfg, agentId, agentPools);
  return [...new Set(chats.map((chat) => chat.projectId))].flatMap((projectId) => {
    const read = readProjectLinePool(projectId);
    if (read.kind === "unreadable") {
      unread.add(`Project **${read.project.name}**: pool settings couldn't be read.`);
    }
    const { project } = read;
    const poolId = line.poolId ?? (read.kind === "read" ? read.poolId : undefined);
    if (!poolId) {
      return [];
    }
    const there = chats.filter((chat) => chat.projectId === projectId);
    const helpers: CallHelperChange[] = mergeHelperChanges(
      there.flatMap(({ row }) => callHelperChanges({ row, agentId, projectId }, poolId, agentPools, agentWithoutPool)),
    );
    return poolId !== DEFAULT_ACCOUNT_POOL_ID || helpers.length > 0
      ? [
          {
            project,
            poolId,
            callers: there.some((chat) => !chat.dialled),
            dialled: there.some((chat) => chat.dialled),
            helpers,
          },
        ]
      : [];
  });
}

export async function readPhoneLinePart(deps: PartDeps): Promise<EntryText | undefined> {
  const line = readPayingLine(deps.cfg);
  if (!line) {
    return undefined;
  }
  if (!openRoutingStoreHandle() || !sessionsDbReady()) {
    throw new Error("pools or chats can't be read");
  }
  const pools = listAccountPools();
  const names = new Map(pools.map((pool) => [pool.id, pool.name]));
  const say = {
    agent: (id: string) => resolveAgentName(deps.cfg, id),
    pool: (id: string) => names.get(id) ?? (id === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : id),
  };
  if (line.poolId && line.poolId !== DEFAULT_ACCOUNT_POOL_ID && !names.has(line.poolId)) {
    return missingPoolText({ ...line, poolId: line.poolId }, deps.updatedOn, say);
  }
  const unread = new Set<string>();
  const changes = readChanges(deps.cfg, await readCallChats(line, deps, unread), line, unread);
  // What Arc uses by itself in the pools that pay now; no chat on a coding harness is read here, so no harness's own yes.
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const now = [...new Set(changes.map((change) => change.poolId))];
  // Listening asks for its account on purpose, so it may get one that Arc uses for nothing by itself. Speech doesn't.
  const listening = now
    .flatMap((poolId) =>
      phoneLineListeningAccounts({ cfg: deps.cfg, poolId, listeningProvider: LISTENING_PROVIDER }, store),
    )
    .filter((id) => storedProfileCanBill(store, id));
  const billing = [...new Set([...now.flatMap((id) => accountsBillingIn(id, [], pools, store)), ...listening])];
  return phoneLineText(changes, [...unread], line, deps.updatedOn, { billing }, say);
}
