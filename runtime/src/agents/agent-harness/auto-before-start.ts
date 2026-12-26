/**
 * Auto for a new chat whose place is not settled yet.
 *
 * Auto chooses a chat's model before its first turn (`auto-model/ask.ts`), and by then the chat already runs somewhere.
 * Where the routing rule that serves the chat says for a model where it runs, that is too late: the model Auto picks says
 * where the chat runs. So here Auto is asked first, by the same ask, and its answer goes into the start's decision like a model
 * picked for the chat. The chat's row then keeps the answer, so its first turn does not ask again.
 *
 * Asked only where a model of the rule names a coding harness. Without one the chat runs on Arc whatever Auto picks,
 * and its first turn asks as before.
 */

import { isChainEntryThinkingLevel } from "../../canon/chain-entry.js";
import type { EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { countedChatFastMode } from "../../config/sessions/chat-fast-mode.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { AUTO_MODEL_PINNED_REASON } from "../../sessions/model-initiated-by.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { resolveAgentDir } from "../agent-scope.js";
import { chatRoutingContext } from "../routing/chat-context.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import type { RoutingContext } from "../routing/providers.js";
import { resolveRoute } from "../routing/router.js";
import { readRoutingTable } from "../routing/store.js";
import { readTurnUseContextOfRun } from "../turn-use-context-of-run.js";
import { currentTurnUseScope, runInTurnUseScope, withoutTurnUseScope } from "../turn-use-scope.js";
import { startRuleNamingHarness } from "./session-target-decision.js";

const log = createSubsystemLogger("agent-harness");
const autoLog = createTaggedLogger(log, "auto-model");

/** What the chat's row keeps of Auto's answer: that it was asked, and what it chose. */
export type StartAutoRow = Pick<
  SessionEntry,
  "autoModelAsked" | "autoModelChoice" | "providerOverride" | "modelOverride" | "modelInitiatedBy" | "thinkingLevel"
>;

export type StartAutoAnswer = {
  /** The model Auto chose, as `provider/model`; absent when it chose none, and routing's own order stands. */
  model?: string;
  /** The level Auto chose with it. */
  thinking?: EffortLevel;
  row: StartAutoRow;
};

type AskAutoAtStartParams = {
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey: string;
  /** The chat's row, when it has one before it starts. */
  entry?: SessionEntry;
  /** The chat was started on Auto: by the person from its model picker, or by an agent (`startedByAgent`). */
  startedOnAuto?: boolean;
  startedByAgent?: boolean;
  /** The turn that starts the chat, which judges the accounts the ask may use; the person's own when left out. */
  turn?: Pick<TurnUseContext, "unattended" | "outside">;
  /** The chat's first message. */
  prompt?: string;
  /** The level picked for the chat: Auto then leaves it. */
  effort?: string;
  /** The pool the chat will be on, one picked with its first message included: Auto chooses among its accounts only. */
  poolScope?: HarnessPoolScope;
};

/** The chat's routing context as its first turn builds it, on the pool it will be on, which its row may not hold yet. */
function startRoutingContext(params: AskAutoAtStartParams): RoutingContext {
  const { poolScope } = params;
  return {
    ...chatRoutingContext({ sessionKey: params.sessionKey, agentId: params.agentId, entry: params.entry }),
    ...(poolScope?.projectId ? { projectId: poolScope.projectId } : {}),
    ...(poolScope?.sessionPoolId
      ? {
          poolId: poolScope.sessionPoolId,
          sessionPoolAssignedBy: poolScope.sessionPoolAssignedBy,
          sessionPoolInheritedFromOperator: poolScope.sessionPoolInheritedFromOperator,
        }
      : {}),
  };
}

/** One ask at a time per chat: two first messages at once get the one answer. */
const asking = new Map<string, Promise<StartAutoAnswer | undefined>>();

/**
 * Auto's answer for a new chat, or undefined when its start does not depend on Auto: nothing asks it, or no model of the
 * rule that serves it names a harness. Never throws: a failed ask leaves routing's own order, as in a turn.
 */
export async function askAutoAtStart(params: AskAutoAtStartParams): Promise<StartAutoAnswer | undefined> {
  const key = params.sessionKey.trim().toLowerCase();
  const running = asking.get(key);
  if (running) {
    return await running;
  }
  const ask = decideAutoAtStart(params).catch((error: unknown) => {
    log.warn(`evt=auto_at_start_failed session=${params.sessionKey} error=${formatErrorMessage(error)}`);
    return undefined;
  });
  asking.set(key, ask);
  try {
    return await ask;
  } finally {
    asking.delete(key);
  }
}

async function decideAutoAtStart(params: AskAutoAtStartParams): Promise<StartAutoAnswer | undefined> {
  const { cfg, agentId, sessionKey, entry, startedOnAuto } = params;
  if (entry?.modelOverride?.trim() || entry?.autoModelAsked) {
    return undefined;
  }
  // The chat's own row can't be read, so the pool that pays for it isn't known: nothing is asked, and the start refuses.
  if (params.poolScope?.sessionRowUnreadable && !params.poolScope.sessionPoolId?.trim()) {
    return undefined;
  }
  const ruleId = startRuleNamingHarness({
    agentId,
    ...(params.poolScope?.projectId ? { projectId: params.poolScope.projectId } : {}),
    table: readRoutingTable(),
  });
  if (!ruleId) {
    return undefined;
  }
  const routingContext = { ...startRoutingContext(params), placeOpenRuleId: ruleId };
  const route = resolveRoute({ cfg, context: routingContext });
  // An agent's start on Auto never comes before the operator's rule (`auto-model/precedence.ts`). This rule is stopped, as
  // its first model names a removed account: nothing is asked, and the start says why.
  if (params.startedByAgent && route.source === "none" && route.removedAccountRefused) {
    return undefined;
  }
  // Another rule than the one the start reads can serve the turn (one on the chat's surface): its Auto is not asked here.
  if (!startedOnAuto && route.autoPick?.ruleId !== ruleId) {
    return undefined;
  }
  // No words to choose from yet (a recording): the first model's own place decides, and Auto is not asked in the chat
  // later, when its place is settled and only the models for that place are left to choose from.
  if (!params.prompt?.trim()) {
    return { row: { autoModelAsked: true } };
  }
  const asked: SessionEntry = {
    ...(entry ?? { sessionId: "", updatedAt: Date.now() }),
    ...(startedOnAuto ? { autoModelPending: true as const } : {}),
    ...(startedOnAuto && params.startedByAgent ? { autoModelStartedByAgent: true as const } : {}),
    ...(params.effort?.trim() ? { thinkingLevel: params.effort.trim() } : {}),
  };
  const { askAutoBeforeTurn } = await import("../auto-model/ask.runtime.js");
  const poolId = route.poolId ?? DEFAULT_ACCOUNT_POOL_ID;
  const starting =
    params.turn ?? readTurnUseContextOfRun({ sessionKey, poolId, messageOrigin: "operator", trigger: "user" });
  // An agent's start runs inside the starter's own turn, whose pool a scope inside it would keep. The new chat's pool
  // pays for this question, so that scope is left; what it says of the turn is kept, each flag the stricter.
  const outer = currentTurnUseScope();
  const turn: TurnUseContext = {
    unattended: starting.unattended || outer?.unattended === true,
    outside: starting.outside || outer?.outside === true,
    poolId,
  };
  const askInTurn = <T>(ask: () => T): T => withoutTurnUseScope(() => runInTurnUseScope(turn, ask));
  const { thinking } = await askInTurn(() =>
    askAutoBeforeTurn({
      cfg,
      agentDir: resolveAgentDir(cfg, agentId),
      agentId,
      entry: asked,
      sessionKey,
      canPersist: true,
      route,
      routingContext,
      prompt: params.prompt ?? "",
      callerNamedModel: false,
      // The chat has no row to write yet: its start writes this answer with it.
      persist: async () => {},
      beforeRow: true,
      log,
      autoLog,
    }),
  );
  return answerOf(asked, thinking);
}

/** The answer as `askAutoBeforeTurn` left it on the entry it was given. */
function answerOf(asked: SessionEntry, thinking: string | undefined): StartAutoAnswer {
  const { providerOverride, modelOverride, modelInitiatedBy, autoModelChoice } = asked;
  const chose = modelInitiatedBy === "auto" && providerOverride && modelOverride;
  const level = thinking && isChainEntryThinkingLevel(thinking) ? thinking : undefined;
  return {
    ...(chose ? { model: `${providerOverride}/${modelOverride}` } : {}),
    ...(chose && level ? { thinking: level } : {}),
    row: {
      // Also when it chose nothing: the chat's place is settled by routing's own order then, and Auto is asked once.
      autoModelAsked: true,
      ...(autoModelChoice ? { autoModelChoice } : {}),
      ...(chose ? { providerOverride, modelOverride, modelInitiatedBy } : {}),
      ...(chose && thinking ? { thinkingLevel: thinking } : {}),
    },
  };
}

/**
 * What is kept of an answer whose model was passed over at its limit: that Auto was asked. The pick on the row would put
 * the chat on the model it could not start on, and its level and record belong to that model.
 */
export function withoutAutoPick(answer: StartAutoAnswer | undefined): StartAutoAnswer | undefined {
  return answer && { row: { autoModelAsked: true } };
}

/**
 * Fast mode comes off a row where Auto was due, as the ask before a turn takes it off (`auto-model/ask.ts`): what it costs
 * on the model that answers now was never shown. Written as undefined, since a save merges over the stored row.
 */
function fastModeOff(entry: SessionEntry | undefined): Partial<SessionEntry> {
  return countedChatFastMode(entry) === true ? { fastMode: undefined, fastModeCostShown: undefined } : {};
}

/** What the row of a chat opened on Arc keeps of Auto's answer at its start. `entry` is the row it goes on. */
export function startRowOf(
  answer: StartAutoAnswer | undefined,
  entry: SessionEntry | undefined,
): Partial<SessionEntry> | undefined {
  return (
    answer && {
      ...answer.row,
      // A start on Auto is spent by this ask.
      autoModelPending: undefined,
      autoModelStartedByAgent: undefined,
      ...fastModeOff(entry),
    }
  );
}

/**
 * An open chat learns what the ask wrote on its row (`written`), as after a turn's own ask: Auto's pick, and a fast mode
 * taken off, also when nothing was picked.
 */
export function announceStartAuto(sessionKey: string, written: Partial<SessionEntry> | undefined): void {
  if (written && (written.modelInitiatedBy === "auto" || "fastMode" in written)) {
    emitSessionLifecycleEvent({ sessionKey, reason: AUTO_MODEL_PINNED_REASON });
  }
}

/**
 * Keep Auto's answer on a chat whose row is saved. On a coding harness the start has written the model and its level
 * itself, so only that Auto was asked and what it chose is added. A failed write costs the chat that record, never its
 * start.
 */
export async function keepStartAuto(params: {
  storePath: string;
  sessionKey: string;
  answer: StartAutoAnswer | undefined;
  onHarness?: boolean;
}): Promise<void> {
  const { answer } = params;
  if (!answer) {
    return;
  }
  const { autoModelAsked, autoModelChoice } = answer.row;
  const kept: StartAutoAnswer = params.onHarness
    ? { row: { autoModelAsked, ...(autoModelChoice ? { autoModelChoice } : {}) } }
    : answer;
  let written: Partial<SessionEntry> | undefined;
  try {
    await SessionStore.update(params.storePath, params.sessionKey, async (entry) => {
      written = startRowOf(kept, entry);
      return written ?? {};
    });
    // On a harness the row had Auto's pick from the start itself.
    announceStartAuto(params.sessionKey, { ...written, modelInitiatedBy: answer.row.modelInitiatedBy });
  } catch (error) {
    log.warn(`evt=auto_at_start_not_kept session=${params.sessionKey} error=${formatErrorMessage(error)}`);
  }
}
