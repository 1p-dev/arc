import { modelKey } from "../../agents/model-key.js";
import { jobAccount, modelRefFor, parseModelRef, resolveDefaultModelForAgent } from "../../agents/model-selection.js";
import { chatRoutingContext } from "../../agents/routing/chat-context.js";
import { routeModelChosenBy } from "../../agents/routing/chosen-by.js";
import { diagnoseRoutingTable, newRoutingDiagnosticErrors } from "../../agents/routing/diagnostics.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import { describeDefaultRules } from "../../agents/routing/needs.js";
import { ROUTING_PREDICATE_PROVIDERS, type RoutingContext } from "../../agents/routing/providers.js";
import { MODEL_ROLES } from "../../agents/routing/roles.js";
import { primeRouterCatalog, resolveProviderFlagships, resolveRoute } from "../../agents/routing/router.js";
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
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { resolveAttemptThinking } from "../../agents/thinking-resolution.js";
import { describeTraceReason } from "../../canon/displacement.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { ModelRoutingSchema, SessionRoutingOverrideSchema } from "../../config/zod-schema.model-routing.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingActivateParams,
  validateRoutingAgentsMayAskSetParams,
  validateRoutingDeactivateParams,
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
import { isOperatorCaller } from "./agent-config-writer.js";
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
        diagnostics: diagnoseRoutingTable(table, notRoutableModels),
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
          "only the operator turns on letting agents ask to use models outside routing, on Agent Models; an agent can only turn it off",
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

  "routing.set": async ({ params, respond }) => {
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
    const parsed = ModelRoutingSchema.safeParse((params as { table: unknown }).table);
    if (!parsed.success) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid routing table: ${parsed.error.message}`),
      );
      return;
    }
    // A fallback is an automatic choice, so the write refuses a model the operator keeps out of automatic use.
    const notRoutableModels = readNotRoutableModelKeys();
    const diagnostics = diagnoseRoutingTable(parsed.data, notRoutableModels);
    // The gate is NON-REGRESSIVE: it refuses the errors this write would
    // introduce, not every error the table happens to carry. An absolute gate
    // deadlocks a table that is already invalid -- the offending rules cannot
    // be repaired (fixing one still leaves the others failing the check) and
    // unrelated edits such as the default chain become collateral. A store we
    // cannot read yields an empty baseline, which falls back to the strict gate.
    let existing: ReturnType<typeof readRoutingTable> | undefined;
    let baseline: ReturnType<typeof diagnoseRoutingTable> = [];
    try {
      existing = readRoutingTable();
      baseline = diagnoseRoutingTable(existing, notRoutableModels);
    } catch {
      existing = undefined;
      baseline = [];
    }
    const introduced = newRoutingDiagnosticErrors(diagnostics, baseline);
    if (introduced.length > 0) {
      respond(
        false,
        { ok: false, diagnostics, introduced },
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "routing table change introduces new semantic errors; fix the reported conditions before saving",
          { details: { diagnostics, introduced } },
        ),
      );
      return;
    }
    try {
      // Preserve the migration stamp; the table replace is otherwise total.
      writeRoutingTable({ ...parsed.data, migratedFrom: existing?.migratedFrom });
      // Tell live UI surfaces (composer default label, catch-all summary
      // cards) to re-resolve -- a provider re-order changes the implicit
      // default without any config.changed signal.
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, diagnostics }, undefined);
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

  "routing.test": async ({ params, respond, context }) => {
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
    try {
      const cfg = loadConfig();
      // Make sure availability/capability data is primed so simulations match
      // live resolution (no-op when already primed).
      await primeRouterCatalog(cfg);
      const rawContext = (params as { context?: Record<string, unknown> }).context;
      // A web chat's picker asks what its next turn gets: the context is the
      // chat's own, as the turn builds it, not what the browser could guess.
      const chatSessionKey = typeof rawContext?.chatSessionKey === "string" ? rawContext.chatSessionKey.trim() : "";
      const routingContext = chatSessionKey
        ? chatRoutingContext({
            sessionKey: chatSessionKey,
            ...(typeof rawContext?.agentId === "string" && rawContext.agentId.trim()
              ? { agentId: rawContext.agentId.trim() }
              : {}),
            entry: loadSessionEntry(chatSessionKey).entry,
          })
        : jobSimulationContext({
            cfg,
            context: sanitizeContext(rawContext),
            readChat: (sessionKey) => loadSessionEntry(sessionKey).entry,
          });
      const route = resolveRoute({ cfg, context: routingContext });
      // The effective thinking level of every chain entry, primary first,
      // from the same ladder every attempt runs (agents/thinking-resolution.ts)
      // with no chat-level input: a chat's own level would win over each row.
      // Simulation therefore proves effort, not only the chain.
      const catalog = await context?.loadGatewayModelCatalog?.();
      const effort = [
        ...(route.primary ? [modelKey(route.primary.provider, route.primary.model)] : []),
        ...route.fallbacks,
      ].flatMap((raw) => {
        const ref = parseModelRef(raw, undefined, cfg);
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
      });
      // What was passed over and why, in words: a row the router left out of
      // the chain (ignored, not connected, kept out of automatic use...), so a
      // simulation says what a call would skip, not only what it would use.
      const passedOver = (route.dropped ?? []).map((row) => ({
        ref: row.ref,
        reason: row.reason,
        why: describeTraceReason(row.reason),
      }));
      respond(
        true,
        {
          route,
          // What chose the route's model, for the chat's model chip (agents/routing/chosen-by.ts).
          chosenBy: routeModelChosenBy(route, readRoutingTable().rules) ?? null,
          effort,
          passedOver,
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
