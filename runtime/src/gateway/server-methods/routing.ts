import { withOwnSignInCheck } from "../../acp/control-plane/own-sign-in-check.js";
import { isHarnessAgent } from "../../agents/agent-harness/execution-kind.js";
import { withPlainStart } from "../../agents/agent-harness/plain-start.js";
import {
  eligibleHarnessesForEntry,
  startRuleNamingHarness,
} from "../../agents/agent-harness/session-target-decision.js";
import { withAuthProfileStoreReadScope } from "../../agents/auth-profiles/store.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { modelKey } from "../../agents/model-key.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { jobAccount, modelRefFor, parseModelRef, resolveDefaultModelForAgent } from "../../agents/model-selection.js";
import { chatRoutingContext } from "../../agents/routing/chat-context.js";
import { routeModelChosenBy, sessionModelChosenBy } from "../../agents/routing/chosen-by.js";
import { diagnoseRoutingTable } from "../../agents/routing/diagnostics.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import { describeDefaultRules } from "../../agents/routing/needs.js";
import { ROUTING_PREDICATE_PROVIDERS, type RoutingContext } from "../../agents/routing/providers.js";
import { MODEL_ROLES } from "../../agents/routing/roles.js";
import { buildRouteDecisionFromRoute } from "../../agents/routing/route-decision.js";
import { readRouterNameCheck } from "../../agents/routing/router-name-entries.js";
import {
  formatRoutePrimaryEntry,
  primeRouterCatalog,
  resolveProviderFlagships,
  resolveRoute,
} from "../../agents/routing/router.js";
import {
  activateRoute,
  deactivateRoute,
  deleteSessionRoutingRows,
  getSessionRoute,
  readAgentsMayAskOutsideRouting,
  readRoutingTable,
  readAllowedModelKeys,
  readNotRoutableModelKeys,
  readUnavailableModels,
  setModelIgnored,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setSessionRoute,
} from "../../agents/routing/store.js";
import { commitRoutingTable } from "../../agents/routing/table-commit.js";
import { resolveAttemptThinking } from "../../agents/thinking-resolution.js";
import { resolveOperatorDeviceDenial } from "../../agents/tools/policy/operator-devices.js";
import { isHeldRunOwnerTurn } from "../../agents/turn-origin.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { describeTraceReason } from "../../canon/displacement.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { SessionRoutingOverrideSchema } from "../../config/zod-schema.model-routing.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { chatRowHasStarted } from "../../sessions/chat-started.js";
import { previewSessionModelPin } from "../../sessions/reconcile-model-pin.js";
import { damagedChatOf } from "../damaged-chat-refusal.js";
import { isPlatformCallerOwnedSessionKey } from "../platform-caller-session.js";
import { PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE, platformCallerManageWsError } from "../platform-caller.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingActivateParams,
  validateRoutingAgentsMayAskSetParams,
  validateRoutingDeactivateParams,
  validateRoutingEligibleHarnessesParams,
  validateRoutingFlagshipsParams,
  validateRoutingGetParams,
  validateRoutingModelSetIgnoredParams,
  validateRoutingModelSetNotRoutableParams,
  validateRoutingProvidersParams,
  validateRoutingSessionGetParams,
  validateRoutingSessionSetParams,
  validateRoutingSetParams,
  validateRoutingTestParams,
} from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { isInternalLoopbackToolCaller, isOperatorCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import {
  describeRoutingTestPools,
  withNamedProject,
  withOperatorSimulatedPool,
  withSimulatedAgentProject,
} from "./routing-pool-context.js";
import type { GatewayRequestHandlers } from "./types.js";

// Model Router control plane. Routing data lives in the runtime-owned SQLite
// store (no config writes, no restarts): `routing.set` replaces the whole
// table after Zod validation, `routing.test` is a pure simulation, the
// session/activation methods back per-chat routes and scoped (voice)
// overrides. The UI Routing tab, the plugin `routing` tool, and the voice
// lifecycle all drive these.

/** A simulation's context as `routing.test` hands it to the router: known keys, trimmed, nothing else. */
export function sanitizeContext(raw: Record<string, unknown> | undefined): RoutingContext {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    agentId: str(raw?.agentId),
    sessionId: str(raw?.sessionId),
    surface: str(raw?.surface),
    voiceMode: typeof raw?.voiceMode === "boolean" ? raw.voiceMode : undefined,
    taskKind: str(raw?.taskKind),
    jobId: str(raw?.jobId),
    flowId: str(raw?.flowId),
    messageChannel: str(raw?.messageChannel),
    scope: str(raw?.scope),
    // The project the caller asks about, for a chat the runtime cannot read it from (a blank new chat has none yet).
    projectId: str(raw?.projectId),
    // A job's need (`fast` or `cheap`), so a simulation answers what that job gets.
    ...(raw?.need === "fast" || raw?.need === "cheap" ? { need: raw.need } : {}),
    // The account the job runs on, and whether a person is using its chat
    // (agents/model-picks.ts): a pick by need stays on that account.
    ...(() => {
      const account = raw?.account as Record<string, unknown> | undefined;
      const provider = str(account?.provider);
      return provider
        ? {
            account: {
              provider,
              ...(str(account?.profileId) ? { profileId: str(account?.profileId) } : {}),
              ...(str(account?.model) ? { model: str(account?.model) } : {}),
            },
          }
        : {};
    })(),
    ...(typeof raw?.attended === "boolean" ? { attended: raw.attended } : {}),
  };
}

/** The chat's model, as its session row carries it: what `jobAccount` reads for a job of that chat. */
export type ChatModelRow = {
  modelProvider?: string;
  model?: string;
  authProfileOverride?: string;
  /** The chat's pin, which the next turn runs on before anything the chat last ran. */
  providerOverride?: string;
  modelOverride?: string;
};

/**
 * A job by need simulated for one chat (`need` with `sessionId`) resolves as that job does
 * (`resolveModelForJob`): on the chat's account and model, read from its session row as `jobAccount` reads them
 * (unless the simulation names the account itself), attended, and without the chat's own route, which is the
 * chat's and not its jobs'. So a cheap or fast job in a chat pinned to a kept-out key shows the chat's own model
 * (`needSource: session-model`), as the run gets it. The chat's pin comes first, as a run reads it (without the
 * run's allowlist and reconcile steps): a pinned chat that has not run yet simulates on its pin, not on the default
 * route's account. Any other simulation is unchanged.
 */
export function jobSimulationContext(params: {
  cfg: PlayerOneConfig;
  context: RoutingContext;
  readChat: (sessionKey: string) => ChatModelRow | undefined;
}): RoutingContext {
  const { sessionId, ...rest } = params.context;
  if (!rest.need || !sessionId) {
    return params.context;
  }
  // The chat's agent, as a job of that chat names it.
  const job = { ...rest, agentId: rest.agentId ?? resolveAgentIdFromSessionKey(sessionId) };
  if (job.account) {
    return job;
  }
  const row = params.readChat(sessionId);
  // A pin without a provider takes the agent's default one, as the turn reads it.
  const pin = row?.modelOverride?.trim()
    ? modelRefFor(
        row.providerOverride?.trim() ||
          resolveDefaultModelForAgent({ cfg: params.cfg, agentId: job.agentId })?.provider,
        row.modelOverride,
        params.cfg,
      )
    : null;
  const profileId = row?.authProfileOverride?.trim() || undefined;
  const chat = jobAccount({
    cfg: params.cfg,
    agentId: job.agentId,
    ...(pin ? { turn: { provider: pin.provider, model: pin.model, ...(profileId ? { profileId } : {}) } } : {}),
    ...(row ? { session: row } : {}),
  });
  return chat ? { ...job, account: chat.account, attended: job.attended ?? chat.attended } : job;
}

/** What `routing.test` says of the route one context gets: the route itself, what chose it, its levels and its skips. */
function simulateRoute(cfg: PlayerOneConfig, routingContext: RoutingContext, catalog: ModelCatalogEntry[] | undefined) {
  const route = resolveRoute({ cfg, context: routingContext });
  // The effective thinking level of every chain entry, primary first,
  // from the same ladder every attempt runs (agents/thinking-resolution.ts)
  // with no chat-level input: a chat's own level would win over each row.
  // Simulation therefore proves effort, not only the chain.
  // One accounts store for every row's effort, however long the chain (whole-scan audit, row 3).
  const primaryEntry = formatRoutePrimaryEntry(route);
  const effort = withAuthProfileStoreReadScope(() =>
    [...(primaryEntry ? [primaryEntry] : []), ...route.fallbacks].flatMap((raw) => {
      const bareRaw = splitTrailingAuthProfile(splitTrailingThinkingLevel(raw).ref).model;
      const ref = parseModelRef(bareRaw, undefined, cfg);
      if (!ref) {
        return [];
      }
      const resolved = resolveAttemptThinking({
        cfg,
        provider: ref.provider,
        model: ref.model,
        catalog,
        route,
        agentId: routingContext.agentId,
      });
      return [
        {
          model: raw,
          level: resolved.level,
          source: resolved.source,
          ...(resolved.ruleId ? { ruleId: resolved.ruleId } : {}),
          ...(resolved.requested ? { requested: resolved.requested } : {}),
        },
      ];
    }),
  );
  // What was passed over and why, in words: a row the router left out of
  // the chain (ignored, not connected, kept out of automatic use...), so a
  // simulation says what a call would skip, not only what it would use.
  const passedOver = (route.dropped ?? []).map((row) => ({
    ref: row.ref,
    reason: row.reason,
    why: describeTraceReason(row.reason),
  }));
  const primaryEffort = effort[0]?.level;
  const primaryCatalogLabel =
    route.source !== "none"
      ? catalog?.find((item) => item.provider === route.primary.provider && item.id === route.primary.model)?.name
      : undefined;
  const routeDecision = buildRouteDecisionFromRoute({
    route,
    rules: readRoutingTable().rules,
    modelLabel: primaryCatalogLabel,
    effort: primaryEffort,
  });
  return {
    route,
    // What chose the route's model, for the chat's model chip (agents/routing/chosen-by.ts).
    chosenBy: routeModelChosenBy(route, readRoutingTable().rules) ?? null,
    ...(routeDecision ? { routeDecision } : {}),
    effort,
    passedOver,
  };
}

export const routingHandlers: GatewayRequestHandlers = {
  "routing.get": async ({ params, respond }) => {
    if (!validateRoutingGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.get params: ${formatValidationErrors(validateRoutingGetParams.errors)}`,
        ),
      );
      return;
    }
    // `unavailable` lets control-plane surfaces mark chain entries the
    // compiler will skip (flagged not_in_catalog / model_not_found) instead
    // of letting a chain shrink silently. Additive: routing.* registers
    // params-only schemas, so older clients simply ignore the field.
    const table = readRoutingTable();
    const notRoutableModels = readNotRoutableModelKeys();
    respond(
      true,
      {
        table,
        unavailable: readUnavailableModels(),
        // The models the operator keeps out of automatic use (the lower list on
        // Agent Models): `provider/model` keys, in no order.
        notRoutableModels: [...notRoutableModels].toSorted(),
        // The chat models the operator allowed one by one: used automatically although their account is kept out.
        allowedModels: [...readAllowedModelKeys("chat")].toSorted(),
        diagnostics: diagnoseRoutingTable(table, notRoutableModels, readRouterNameCheck()),
        // The valid role vocabulary, inline. Callers that cannot reach
        // `routing.providers` (the agent-facing `routing` tool exposes no such
        // action) still need to know what a role may be before writing one.
        roles: MODEL_ROLES,
        // The built-in default rules (routing/needs.ts), each with the operator
        // rule that covers it, so the routing page lists them without a copy
        // of its own. Additive: an older client ignores it.
        defaultRules: describeDefaultRules(table.rules),
        // The switch "Agents can ask to use models outside routing" (canon/agent-model-choice.ts): off by default.
        agentsMayAskOutsideRouting: readAgentsMayAskOutsideRouting(),
      },
      undefined,
    );
  },

  "routing.agentsMayAsk.set": async ({ params, respond, client }) => {
    if (!validateRoutingAgentsMayAskSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.agentsMayAsk.set params: ${formatValidationErrors(validateRoutingAgentsMayAskSetParams.errors)}`,
        ),
      );
      return;
    }
    const { on } = params as { on: boolean };
    // Only the operator turns it on: an agent's call may only turn it off, like any move down.
    if (on && !isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "only the operator turns on letting agents ask to use models outside routing, on Routing & Models → Chat & Rules; an agent can only turn it off",
          { details: { reason: "operator_only" } },
        ),
      );
      return;
    }
    try {
      const changed = setAgentsMayAskOutsideRouting(on);
      respond(true, { ok: true, agentsMayAskOutsideRouting: on, changed }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.set": async ({ params, respond, client }) => {
    if (!validateRoutingSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.set params: ${formatValidationErrors(validateRoutingSetParams.errors)}`,
        ),
      );
      return;
    }
    try {
      const committed = commitRoutingTable((params as { table: unknown }).table, {
        byOperator: isOperatorCaller(client),
      });
      if (committed.ok) {
        respond(true, { ok: true, diagnostics: committed.diagnostics }, undefined);
      } else if (committed.reason === "invalid") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid routing table: ${committed.message}`),
        );
      } else if (committed.reason === "agent-named-account") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, committed.message, { details: { reason: "operator_only" } }),
        );
      } else {
        respond(
          false,
          { ok: false, diagnostics: committed.diagnostics, introduced: committed.introduced },
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "routing table change introduces new semantic errors; fix the reported conditions before saving",
            { details: { diagnostics: committed.diagnostics, introduced: committed.introduced } },
          ),
        );
      }
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.model.setIgnored": async ({ params, respond }) => {
    if (!validateRoutingModelSetIgnoredParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.model.setIgnored params: ${formatValidationErrors(
            validateRoutingModelSetIgnoredParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { modelKey: rawModelKey, ignored } = params as {
      modelKey: string;
      ignored: boolean;
    };
    const slash = rawModelKey.indexOf("/");
    const provider = rawModelKey.slice(0, slash).trim();
    const model = rawModelKey.slice(slash + 1).trim();
    if (slash <= 0 || !provider || !model) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "modelKey must be a full provider/model reference"),
      );
      return;
    }
    // #491: raw concatenation here disagreed with every reader for a model
    // whose id already begins with its own provider. The operator's ignore was
    // then stored under a key nothing would ever match, and did nothing at all,
    // silently. Same derivation as the router and the annotation now.
    const canonicalModelKey = modelKey(provider, model);
    try {
      const changed = setModelIgnored(canonicalModelKey, ignored);
      if (changed) {
        emitRouteEvent({ type: "route.table_updated" });
      }
      respond(true, { ok: true, changed, modelKey: canonicalModelKey, ignored }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.model.setNotRoutable": async ({ params, respond, client }) => {
    if (!validateRoutingModelSetNotRoutableParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.model.setNotRoutable params: ${formatValidationErrors(
            validateRoutingModelSetNotRoutableParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { modelKey: rawModelKey, notRoutable } = params as { modelKey: string; notRoutable: boolean };
    const slash = rawModelKey.indexOf("/");
    const provider = rawModelKey.slice(0, slash).trim();
    const model = rawModelKey.slice(slash + 1).trim();
    if (slash <= 0 || !provider || !model) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "modelKey must be a full provider/model reference"),
      );
      return;
    }
    // The same derivation as the ignore and every reader (#491).
    const canonicalModelKey = modelKey(provider, model);
    // Taking a block away makes the model automatic again, so it is the operator's; blocking is free.
    if (!notRoutable && !isOperatorCaller(client) && readNotRoutableModelKeys().has(canonicalModelKey)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "lifting a block on a model is the operator's: they do it on the kind's page. An agent may block a model, not unblock one",
        ),
      );
      return;
    }
    try {
      const changed = setModelNotRoutable(canonicalModelKey, notRoutable);
      if (changed) {
        emitRouteEvent({ type: "route.table_updated" });
      }
      respond(true, { ok: true, changed, modelKey: canonicalModelKey, notRoutable }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.test": async ({ params, respond, context, client }) => {
    if (!validateRoutingTestParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.test params: ${formatValidationErrors(validateRoutingTestParams.errors)}`,
        ),
      );
      return;
    }
    const softwareCaller = client?.internal?.platformCaller;
    if (softwareCaller) {
      const rawContext = (params as { context?: Record<string, unknown> }).context;
      const checkKey = (raw: unknown): boolean => {
        if (raw === undefined) {
          return true;
        }
        return typeof raw === "string" && isPlatformCallerOwnedSessionKey(softwareCaller.actor, raw);
      };
      if (!checkKey(rawContext?.chatSessionKey) || !checkKey(rawContext?.sessionId)) {
        respond(false, undefined, platformCallerManageWsError(PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE));
        return;
      }
    }
    try {
      const cfg = loadConfig();
      // Make sure availability/capability data is primed so simulations match
      // live resolution (no-op when already primed).
      await primeRouterCatalog(cfg);
      const rawContext = (params as { context?: Record<string, unknown> }).context;
      // A web chat's picker asks what its next turn gets: the context is the
      // chat's own, as the turn builds it, not what the browser could guess.
      const chatSessionKey = typeof rawContext?.chatSessionKey === "string" ? rawContext.chatSessionKey.trim() : "";
      // The canonical key, as the turn reads it; its agent is the chat's, whatever the caller names.
      const chat = chatSessionKey ? loadSessionEntry(chatSessionKey) : undefined;
      const settingsDamaged = chat ? damagedChatOf(chat) : undefined;
      const simulated = sanitizeContext(rawContext);
      // The chat's own project wins; the project the caller names serves only a chat with no stored row (a blank
      // new chat), which the runtime cannot read a project from.
      const chatContext = chat
        ? chatRoutingContext({ sessionKey: chat.canonicalKey ?? chatSessionKey, entry: chat.entry })
        : undefined;
      const baseRoutingContext = chatContext
        ? withNamedProject(chatContext, { chatStored: chat?.entry !== undefined, projectId: simulated.projectId })
        : withSimulatedAgentProject(
            jobSimulationContext({
              cfg,
              context: simulated,
              readChat: (sessionKey) => loadSessionEntry(sessionKey).entry,
            }),
          );
      const simulatedPool = withOperatorSimulatedPool({
        context: baseRoutingContext,
        rawPoolId: rawContext?.poolId,
        hasChatSession: Boolean(chatSessionKey || simulated.sessionId),
        client,
      });
      if (!simulatedPool.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, simulatedPool.error));
        return;
      }
      // A chat that hasn't started is answered with the model it will start on, which can be one set to a harness.
      const { agentId, projectId } = simulatedPool.context;
      const placeOpenRuleId =
        chatSessionKey && agentId && !chatRowHasStarted(chat?.entry) && !isHarnessAgent(agentId)
          ? startRuleNamingHarness({ agentId, ...(projectId ? { projectId } : {}), table: readRoutingTable() })
          : undefined;
      const routingContext = { ...simulatedPool.context, ...(placeOpenRuleId ? { placeOpenRuleId } : {}) };
      const catalog = await context?.loadGatewayModelCatalog?.();
      const simulation = simulateRoute(cfg, routingContext, catalog);
      const { route } = simulation;
      // A chat with a stored pin runs that pin, not the route: what its next turn would run it as, after the same
      // migrated and superseded redirects the turn applies first, read from a copy (nothing is written). `route`
      // above stays the router's own answer.
      const pinPreview = previewSessionModelPin({ entry: chat?.entry });
      const pin = pinPreview
        ? {
            model: pinPreview.model,
            ...(pinPreview.migratedFrom ? { migratedFrom: pinPreview.migratedFrom } : {}),
            ...(pinPreview.supersededFrom ? { supersededFrom: pinPreview.supersededFrom } : {}),
            chosenBy: sessionModelChosenBy(pinPreview.entry) ?? null,
          }
        : undefined;
      respond(
        true,
        {
          ...simulation,
          // The same with Arc picked for the new chat: its models set to a coding harness are left out there.
          ...(placeOpenRuleId ? { onArc: simulateRoute(cfg, simulatedPool.context, catalog) } : {}),
          // The chat doesn't run while its stored settings can't be read, so no route here is what it would get.
          ...(settingsDamaged ? { settingsDamaged } : {}),
          ...(pin ? { pin } : {}),
          // The pool in force and why, the chat's own pool, and its project's policy, from the one resolution above
          // (agents/routing/active-pool.ts) so the chooser never recomputes the hierarchy.
          ...describeRoutingTestPools({
            route,
            context: routingContext,
            chatEntry: chat?.entry,
            ...(simulatedPool.applied ? { simulatedPoolApplied: true } : {}),
          }),
          // A job by need: where its model came from, as resolveModelForJob names it (`session-model` when the
          // account had nothing for the need, which `fellBack` says), and why there is none when there is none.
          ...(route.needPick ? { needSource: route.needPick.source } : {}),
          ...(route.needPick?.fellBack ? { fellBack: route.needPick.fellBack } : {}),
          ...(route.source === "none" ? { reason: route.reason } : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.providers": async ({ params, respond }) => {
    if (!validateRoutingProvidersParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.providers params: ${formatValidationErrors(validateRoutingProvidersParams.errors)}`,
        ),
      );
      return;
    }
    const providers = Object.entries(ROUTING_PREDICATE_PROVIDERS).map(([id, provider]) => ({
      id,
      label: provider.label,
      description: provider.description,
      options: provider.options,
      values: provider.finiteValues,
    }));
    respond(true, { providers, roles: MODEL_ROLES }, undefined);
  },

  "routing.flagships": async ({ params, respond }) => {
    if (!validateRoutingFlagshipsParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.flagships params: ${formatValidationErrors(validateRoutingFlagshipsParams.errors)}`,
        ),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      // Primed capabilities decide which rows count as specialists.
      await primeRouterCatalog(cfg);
      respond(true, { flagships: resolveProviderFlagships(cfg) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.session.get": async ({ params, respond }) => {
    if (!validateRoutingSessionGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.session.get params: ${formatValidationErrors(validateRoutingSessionGetParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey } = params as { sessionKey: string };
    respond(true, { use: getSessionRoute(sessionKey) ?? null }, undefined);
  },

  "routing.session.set": async ({ params, respond, client }) => {
    if (!validateRoutingSessionSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.session.set params: ${formatValidationErrors(validateRoutingSessionSetParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey, use } = params as { sessionKey: string; use?: unknown };
    try {
      if (use === null || use === undefined) {
        await setSessionRoute(sessionKey, null);
        respond(true, { ok: true, cleared: true }, undefined);
        return;
      }
      const parsed = SessionRoutingOverrideSchema.safeParse(use);
      if (!parsed.success) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid session route: ${parsed.error.message}`),
        );
        return;
      }
      // The operator's own route is their pick and is honoured as one; an agent's is asked of the rule
      // (canon/agent-model-choice.ts), so a route an agent writes never runs a model outside routing by itself.
      await setSessionRoute(sessionKey, parsed.data, isOperatorCaller(client) ? "operator" : undefined);
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.activate": async ({ params, respond }) => {
    if (!validateRoutingActivateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.activate params: ${formatValidationErrors(validateRoutingActivateParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      sessionKey: string;
      use: unknown;
      owner: string;
      role?: string;
      ttlMs?: number;
      reason?: string;
    };
    const parsed = SessionRoutingOverrideSchema.safeParse(p.use);
    if (!parsed.success) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid activation route: ${parsed.error.message}`),
      );
      return;
    }
    try {
      activateRoute({
        sessionKey: p.sessionKey,
        use: parsed.data,
        owner: p.owner,
        role: p.role,
        ttlMs: p.ttlMs,
        reason: p.reason,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.eligibleHarnesses": async ({ params, respond, client }) => {
    if (!validateRoutingEligibleHarnessesParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.eligibleHarnesses params: ${formatValidationErrors(validateRoutingEligibleHarnessesParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      entry?: string;
      agentId?: string;
      projectId?: string;
      poolId?: string;
      requestedFrom?: string;
      requestedRunId?: string;
    };
    const isAuthorizedLoopbackOwner =
      isInternalLoopbackToolCaller(client) &&
      typeof p.requestedFrom === "string" &&
      typeof p.requestedRunId === "string" &&
      isHeldRunOwnerTurn(p.requestedRunId, p.requestedFrom) &&
      resolveOperatorDeviceDenial({
        sessionKey: p.requestedFrom,
        runId: p.requestedRunId,
        turnAct: true,
      }) === undefined;
    if (!isOperatorCaller(client) && !isAuthorizedLoopbackOwner) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "routing.eligibleHarnesses is available only on the operator's connection or an owner's inside agent turn.",
          {
            details: { reason: "operator_only" },
          },
        ),
      );
      return;
    }
    try {
      const answer = eligibleHarnessesForEntry({
        cfg: loadConfig(),
        ...(p.entry ? { entry: p.entry } : {}),
        ...(p.agentId ? { agentId: p.agentId } : {}),
        ...(p.projectId ? { projectId: p.projectId } : {}),
        ...(p.poolId ? { poolId: p.poolId } : {}),
        ...(isOperatorCaller(client) ? { nameModels: true } : { redactSignInLocations: true }),
      });
      // The sign-in's own refusal names the computer and the account, and a plain start's can too: the operator's
      // connection only, never an agent asking through its tools.
      const { agentId, projectId, poolId } = p;
      const forOperator = isOwnerOperatorCaller(client);
      const result =
        agentId && isOperatorCaller(client)
          ? await withOwnSignInCheck(
              await withPlainStart(answer, { cfg: loadConfig(), agentId, projectId, poolId, forOperator }),
              { agentId, forOperator },
            )
          : answer;
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.deactivate": async ({ params, respond }) => {
    if (!validateRoutingDeactivateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.deactivate params: ${formatValidationErrors(validateRoutingDeactivateParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey, owner } = params as { sessionKey: string; owner?: string };
    respond(true, { ok: true, released: deactivateRoute({ sessionKey, owner }) }, undefined);
  },
};

/**
 * Session deletion hook: remove the chat's routing rows together with the
 * session (per-chat route + any activation). Exported for the sessions delete
 * path; the periodic maintenance sweep covers anything this misses.
 */
export function onSessionDeletedCleanupRouting(sessionKey: string): Promise<void> {
  return deleteSessionRoutingRows(sessionKey);
}
