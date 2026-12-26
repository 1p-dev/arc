/**
 * Auto's ask before a chat's turn, for every path a chat's turn takes: the
 * web app's and an agent's runs (commands/agent.ts) and a chat that arrives on
 * a messaging channel (auto-reply/reply/get-reply.ts; Frank, 2026-11-16:
 * channel chats ask Auto as web chats do, scheduled jobs never do).
 *
 * A chat started on Auto, or one whose route is an Auto pick, chooses its
 * model and effort before its turn: the decision model answers from the
 * prompt, the routing table and the eligible models (an Auto pick's listed
 * models only), and the answer is pinned as Auto's, then read by the caller
 * like any other pin, refusals and all. Auto never holds a turn up: a failure
 * or an unsure answer leaves routing's own model, and the chat is not asked
 * again.
 */

import type { ThinkLevel } from "../../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { countedChatFastMode } from "../../config/sessions/chat-fast-mode.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import { AUTO_MODEL_PINNED_REASON } from "../../sessions/model-initiated-by.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { pinnedAccountMissingExtension } from "../auth-profiles/extension-ready.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { modelKey } from "../model-key.js";
import type { RoutingContext } from "../routing/providers.js";
import { pendingRouterDropSessionPin, removedDirectSessionPin } from "../routing/removed-account-refusal.js";
import { type ResolvedRoute, resolveRoute } from "../routing/router.js";
import { resolvedPoolOfRoute } from "../routing/session-pool-rule.js";
import { readRoutingTable } from "../routing/store.js";
import { resolveAttemptThinking } from "../thinking-resolution.js";
import { autoHasRoutableChoice } from "./available.js";
import { shouldAskAuto } from "./due.js";
import { AUTO_ROUTE_DECISION_EVT, autoRoutePlan } from "./precedence.js";
import { autoWorkChoices, runAutoModel } from "./run.js";

export async function askAutoBeforeTurn(params: {
  cfg: PlayerOneConfig;
  agentDir: string;
  /** The chat's agent, for the level routing gives the model Auto picks. */
  agentId: string | undefined;
  entry: SessionEntry | undefined;
  sessionKey: string | undefined;
  /** The caller holds the session store and the key, so Auto's answer can be stored. */
  canPersist: boolean;
  route: ResolvedRoute;
  routingContext: RoutingContext;
  /** The chat's message, which the decision model reads. */
  prompt: string;
  /** The run names its own model (an explicit override, a channel's configured model): Auto does not ask. */
  callerNamedModel: boolean;
  signal?: AbortSignal;
  /** Stores the entry once Auto has spent its flags and, when it chose, pinned its answer. */
  persist: (entry: SessionEntry) => Promise<void>;
  /** The chat has no row yet (`agent-harness/auto-before-start.ts`): its start writes the answer, and tells of it then. */
  beforeRow?: true;
  log: SubsystemLogger;
  autoLog: TaggedLogger;
}): Promise<{ thinking?: ThinkLevel }> {
  const { cfg, route, routingContext, sessionKey, log, autoLog } = params;
  const sessionEntry = params.entry;
  if (sessionEntry?.authProfileOverride?.trim() || sessionEntry?.modelOverride?.trim()) {
    try {
      const pinStore = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
      if (
        removedDirectSessionPin(sessionEntry, (id) => Boolean(pinStore.profiles[id])) ||
        // Auto's answer would replace the pick, which is kept until its router's deletion is confirmed.
        pendingRouterDropSessionPin(sessionEntry, (id) => Boolean(pinStore.profiles[id])) ||
        pinnedAccountMissingExtension(sessionEntry, pinStore)
      ) {
        return {};
      }
    } catch {
      // Fall through if the auth store cannot be read.
    }
  }
  const voiceRouteOverridesSessionModel = route.voiceSpecific === true;
  const startedOnAuto = sessionEntry?.autoModelPending === true;
  // The level Auto writes as the chat's own, for THIS turn too. The chat's
  // level was read when the session resolved, before Auto asked, so without
  // this the first turn ran at routing's level and the second at Auto's, and
  // the transcript showed the change as an effort divider (mai, 2026-11-11:
  // "Effort Low" after the second reply of a chat Auto had set to low).
  let autoThinking: ThinkLevel | undefined;
  const autoDue =
    sessionEntry !== undefined &&
    shouldAskAuto({
      startedOnAuto,
      routeIsAutoPick: route.autoPick !== undefined,
      askedBefore: sessionEntry.autoModelAsked === true,
      pinned: Boolean(sessionEntry.modelOverride),
      callerNamedModel: params.callerNamedModel,
      liveVoiceRoute: voiceRouteOverridesSessionModel,
    });
  // Which of the operator's routes come before Auto's own choice, decided
  // once from the route that serves the chat (precedence.ts): a chat the
  // operator started on Auto overrides the route it showed, except the route
  // for the kind of work its run declares; a chat an agent started on Auto is
  // served by any rule of the operator's that matches it; a rule set to Auto
  // pick picks among its own models and asks no kind of work.
  // Read only once Auto is due, so a chat that has asked reads no routing table.
  const autoPlan = autoDue
    ? autoRoutePlan({
        route,
        startedOnAuto,
        ...(startedOnAuto && sessionEntry?.autoModelStartedByAgent === true ? { startedBy: "agent" as const } : {}),
        ...(routingContext.scope ? { ownScope: routingContext.scope } : {}),
        table: readRoutingTable(),
      })
    : undefined;
  // The operator's route for the run's kind of work, or for an agent's Auto
  // start any rule of theirs that matches, answers instead of the decision model.
  const autoRouteServes = autoDue && (autoPlan?.kind === "route" || autoPlan?.kind === "rule");
  const askAuto = autoDue && !autoRouteServes;
  // Auto works only with what the rule lets run by itself: with no chat model
  // used automatically it does not start, asks no decision model and spends
  // neither flag, and the turn takes routing's answer, which with nothing
  // routable is the "Select a model" refusal (agents/no-model-failure.ts).
  // Use the pool already resolved on `route` (never falling back to an ignored
  // `sessionEntry.poolId` when `route.poolId` is unset on unseeded Default Pool).
  const poolScope = {
    resolvedPool: resolvedPoolOfRoute(route),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(routingContext.projectId ? { projectId: routingContext.projectId } : {}),
  };
  const autoCanStart = (startedOnAuto || askAuto) && autoHasRoutableChoice(cfg, poolScope);
  if ((startedOnAuto || askAuto) && !autoCanStart) {
    log.info(`auto-model: not started for session ${sessionKey ?? "(none)"}: no chat model is used automatically`);
  }
  if (sessionEntry && autoCanStart && params.canPersist && sessionKey) {
    const entry = sessionEntry;
    // The start flag is spent on the first turn, whether or not Auto could ask.
    delete entry.autoModelPending;
    delete entry.autoModelStartedByAgent;
    // Fast mode turned on before Auto chose (in a restored chat, or by a first `/fast on`) was turned on for another
    // model: what it costs on the one that answers now was never shown. Written as undefined, since a save merges this copy over the stored row, where a deleted field stays.
    const dropsFastMode = autoDue && countedChatFastMode(entry) === true;
    if (dropsFastMode) {
      entry.fastMode = undefined;
      entry.fastModeCostShown = undefined;
    }
    if (autoRouteServes && autoPlan?.kind === "route" && route.primary && routingContext.scope) {
      // The operator's route for this run's kind of work serves it, in its
      // own order: nothing is pinned and no decision model is asked.
      const chosen = modelKey(route.primary.provider, route.primary.model);
      entry.autoModelChoice = { via: "route", model: chosen, route: routingContext.scope };
      autoLog.info({
        evt: AUTO_ROUTE_DECISION_EVT,
        session: sessionKey,
        via: "route",
        route: routingContext.scope,
        rule: autoPlan.ruleId,
        model: chosen,
      });
    } else if (autoRouteServes && autoPlan?.kind === "rule") {
      // An agent started this chat on Auto, and a rule the operator wrote
      // matches it: the rule serves, nothing is pinned and Auto's choice is
      // not recorded, so the chat's chip names the rule.
      autoLog.info({
        evt: AUTO_ROUTE_DECISION_EVT,
        session: sessionKey,
        via: "rule",
        rule: autoPlan.ruleId,
        startedBy: "agent",
        ...(route.primary ? { model: modelKey(route.primary.provider, route.primary.model) } : {}),
      });
    } else if (askAuto && autoPlan) {
      entry.autoModelAsked = true;
      const outcome = await runAutoModel({
        cfg,
        agentDir: params.agentDir,
        prompt: params.prompt,
        ...poolScope,
        ...((route.autoPick?.ruleId ?? route.matchedRuleId)
          ? { matchedRuleId: route.autoPick?.ruleId ?? route.matchedRuleId }
          : {}),
        ...(autoPlan.kind !== "route" && autoPlan.kind !== "rule" && autoPlan.narrowTo.length > 0
          ? { narrowTo: autoPlan.narrowTo }
          : {}),
        // The operator's routes for kinds of work (an advanced rule on
        // scope coding, say): a request that clearly is that work is served
        // by that route, resolved in this chat's own context. Asked only of
        // top-level Auto: a rule set to Auto pick is resolved in one step.
        ...(autoPlan.kind === "classify"
          ? {
              workRoutes: autoWorkChoices({
                cfg,
                ...poolScope,
                ...(route.matchedRuleId ? { ownRuleId: route.matchedRuleId } : {}),
                ...(routingContext.scope ? { ownScope: routingContext.scope } : {}),
                // Of these no model settles where the chat runs, so they are read as a turn on Arc reads them.
                routeFor: (scope) =>
                  resolveRoute({ cfg, context: { ...routingContext, scope, placeOpenRuleId: undefined } }),
              }),
            }
          : {}),
        // Auto's effort starts from routing's level for the model it picks,
        // the one this run would take with no level of the chat's own, and
        // only moves it: down for a clearly basic request, up for a complex
        // one (effort.ts).
        ...(route.thinking ? { routeThinking: route.thinking } : {}),
        effortBaseline: (provider, model, entryLevel) =>
          resolveAttemptThinking({
            cfg,
            provider,
            model,
            agentId: params.agentId,
            route: {
              source: route.source,
              ...(entryLevel ? { thinking: { [modelKey(provider, model)]: entryLevel } } : {}),
            },
          }).level,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (outcome.kind === "chosen") {
        const pinnedModel = outcome.profileId ? `${outcome.model}@${outcome.profileId}` : outcome.model;
        applyModelOverrideToSessionEntry({
          entry,
          selection: { provider: outcome.provider, model: pinnedModel },
          initiatedBy: "auto",
        });
        // A chat started on Auto asked for the model and the effort. A chat
        // whose route is an Auto pick asked for neither, so a level it
        // already holds is its own and beats routing's (R3 in
        // canon/thinking-precedence.ts): the one its starter named with
        // `effort`, or the one it set with models(action=switch), as an
        // arc's main chat does at setup. Auto pins the model and leaves it.
        // Auto asks on the first turn that comes through here, and chat.send
        // did not, so for a chat driven that way the ask came with a
        // teammate's or a timer's turn, after the chat had chosen. On mai
        // (2026-11-10) it read a manager's one-line report as an arc's main
        // chat's prompt and answered low, which then held for every turn.
        const ownLevel = startedOnAuto ? undefined : entry.thinkingLevel;
        if (outcome.thinking && ownLevel === undefined) {
          entry.thinkingLevel = outcome.thinking;
          autoThinking = outcome.thinking;
        }
        // Why the top of a long ladder was not taken (effort.ts, D-1207).
        const heldBack = outcome.effort?.heldBack;
        const heldNote = heldBack ? `; ${heldBack.top} held back, p ${heldBack.p.toFixed(2)}` : "";
        const effortNote =
          ownLevel !== undefined
            ? `, keeping the chat's own ${ownLevel}`
            : outcome.effort
              ? outcome.effort.change === "kept"
                ? ` at routing's ${outcome.effort.baseline}${heldNote ? ` (${heldNote.slice(2)})` : ""}`
                : ` at ${outcome.effort.level} (${outcome.effort.change} from routing's ${outcome.effort.baseline}${heldNote})`
              : outcome.thinking
                ? ` at ${outcome.thinking}`
                : "";
        const chosen = modelKey(outcome.provider, outcome.model);
        const chosenFromRule = outcome.route?.ruleId ?? (autoPlan.kind === "pick" ? autoPlan.ruleId : undefined);
        entry.autoModelChoice = {
          via: outcome.route ? "classified" : "auto",
          model: chosen,
          ...(outcome.route ? { route: outcome.route.scope } : {}),
          ...(chosenFromRule ? { rule: chosenFromRule } : {}),
        };
        const rankedSummary = outcome.ranked.map((item) => `${item.key}:${item.probability.toFixed(2)}`).join(",");
        autoLog.info(
          {
            evt: AUTO_ROUTE_DECISION_EVT,
            session: sessionKey,
            via: outcome.route ? "classified" : "auto",
            ...(outcome.route ? { route: outcome.route.scope, rule: outcome.route.ruleId } : {}),
            model: chosen,
            ...(outcome.profileId ? { profile: outcome.profileId } : {}),
            ...(rankedSummary ? { ranked: rankedSummary } : {}),
            p: outcome.probability.toFixed(2),
            by: outcome.decidedBy,
            ms: outcome.latencyMs,
          },
          `chose ${chosen}${effortNote}`,
        );
      } else {
        autoLog.info(
          {
            evt: AUTO_ROUTE_DECISION_EVT,
            session: sessionKey,
            via: "none",
            kept: outcome.reason,
          },
          `kept routing's model${outcome.detail ? ` (${outcome.detail})` : ""}`,
        );
      }
    }
    await params.persist(entry);
    if (dropsFastMode) {
      // Off the working copy too, so a later save of this turn leaves a switch turned on meanwhile alone.
      delete entry.fastMode;
      delete entry.fastModeCostShown;
    }
    // An open chat learns Auto's pin now: its picker otherwise reads the pin
    // only on a full read, so it showed the routing default for the turn.
    // The same read shows a fast mode taken off above, also when nothing was pinned.
    if (!params.beforeRow && ((entry.modelInitiatedBy === "auto" && entry.modelOverride) || dropsFastMode)) {
      emitSessionLifecycleEvent({ sessionKey, reason: AUTO_MODEL_PINNED_REASON });
    }
  }
  return autoThinking ? { thinking: autoThinking } : {};
}
