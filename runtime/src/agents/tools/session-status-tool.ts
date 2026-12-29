import { Type } from "@sinclair/typebox";
import { accountHiddenLine, shouldHideAccount } from "../../auto-reply/account-visibility.js";
import { answerReachesOwnerAlone } from "../../auto-reply/answer-target.js";
import { normalizeGroupActivation } from "../../auto-reply/group-activation.js";
import { buildHarnessStatusCard } from "../../auto-reply/harness-status.js";
import { getFollowupQueueDepth, resolveQueueSettings } from "../../auto-reply/reply/queue.js";
import { buildStatusMessage } from "../../auto-reply/status.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { getManySessionEntries, resolveStorePath, type SessionEntry } from "../../config/sessions.js";
import { findSessionEntriesBySessionId } from "../../config/sessions.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolveGatewaySessionStoreTargets } from "../../gateway/session-utils.js";
import { canonicalizeSessionKeyForAgent } from "../../gateway/session-utils.lookup.js";
import { isMeteredVirtualAccountCredential } from "../../infra/provider-usage.auth.js";
import {
  formatUsageWindowSummary,
  loadProviderUsageSummary,
  resolveUsageProviderId,
} from "../../infra/provider-usage.js";
import {
  buildAgentMainSessionKey,
  DEFAULT_AGENT_ID,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import { resolvePoolOfSessionRow } from "../../sessions/model-pool-refusal.js";
import { resolvePreferredSessionKeyForSessionIdMatches } from "../../sessions/session-id-resolution.js";
import { resolveAgentDir } from "../agent-scope.js";
import { readRunAnswerTarget, type RunAnswerFacts } from "../answer-target-of-run.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { formatUserTime, resolveUserTimeFormat } from "../date-time.js";
import { resolveModelAuthLabel, resolveModelAuthProfileId } from "../model-auth-label.js";
import { normalizeProviderId, resolveDefaultModelForAgent } from "../model-selection.js";
import { operatorTimeZoneForTurn } from "../prompt/operator-section.js";
import { payingPoolIdOf } from "../routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import type { AnyAgentTool } from "./common.js";
import { readStringParam } from "./common.js";
import { unknownSandboxedAccount, withSandboxedProfileIds } from "./sandboxed-profile-ids.js";
import {
  createSessionVisibilityGuard,
  shouldResolveSessionIdInput,
  createAgentToAgentPolicy,
  isOutsideSessionToolTurn,
  resolveEffectiveSessionToolsVisibility,
  resolveInternalSessionKey,
  resolveSandboxedSessionToolContext,
} from "./sessions-helpers.js";
import { PlatformRefusalError } from "./tool-refusal.js";

const SessionStatusToolSchema = Type.Object({
  sessionKey: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
});

/**
 * The at-most-five keys `session_status` would try, and the first that exists.
 *
 * It used to take the whole store map and index into it, which meant reading and
 * JSON-parsing every row of the agent's store to look at five keys -- inside a
 * turn, every time the tool is called (#727). The candidate list was always
 * bounded, so it is a batched point query: `getManySessionEntries` reads exactly
 * these rows, and the candidate ORDER still decides the winner.
 */
function resolveSessionEntry(params: {
  storePath: string;
  keyRaw: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  includeAliasFallback?: boolean;
  mainTargetKey?: string;
}): { key: string; entry: SessionEntry } | null {
  const keyRaw = params.keyRaw.trim();
  if (!keyRaw) {
    return null;
  }
  const includeAliasFallback = params.includeAliasFallback ?? true;
  const internal = resolveInternalSessionKey({
    key: keyRaw,
    alias: params.alias,
    mainKey: params.mainKey,
    requesterInternalKey: params.requesterInternalKey,
    mainTargetKey: params.mainTargetKey,
  });

  const candidates: string[] = [keyRaw];
  // Requester-relative canonical target first: in a shared store the
  // hardcoded agent:<DEFAULT_AGENT_ID>:* candidates below would otherwise
  // match the DEFAULT agent's main before the requester's own.
  if (includeAliasFallback && internal !== keyRaw) {
    candidates.push(internal);
  }
  if (!keyRaw.startsWith("agent:")) {
    candidates.push(`agent:${DEFAULT_AGENT_ID}:${keyRaw}`);
  }
  if (includeAliasFallback && !keyRaw.startsWith("agent:")) {
    const agentInternal = `agent:${DEFAULT_AGENT_ID}:${internal}`;
    const agentRaw = `agent:${DEFAULT_AGENT_ID}:${keyRaw}`;
    if (agentInternal !== agentRaw && !candidates.includes(agentInternal)) {
      candidates.push(agentInternal);
    }
  }
  if (includeAliasFallback && (keyRaw === "main" || keyRaw === "current")) {
    const defaultMainKey = buildAgentMainSessionKey({
      agentId: DEFAULT_AGENT_ID,
      mainKey: params.mainKey,
    });
    if (!candidates.includes(defaultMainKey)) {
      candidates.push(defaultMainKey);
    }
  }

  const found = getManySessionEntries(params.storePath, candidates);
  for (const key of candidates) {
    const entry = found.get(key);
    if (entry) {
      return { key, entry };
    }
  }

  return null;
}

function resolveSessionKeyFromSessionId(params: {
  cfg: PlayerOneConfig;
  sessionId: string;
  agentId?: string;
}): string | null {
  const trimmed = params.sessionId.trim();
  if (!trimmed) {
    return null;
  }
  // Indexed on `$.sessionId` (#727): a session-status call inside a turn used to
  // materialise the whole combined store to find one row.
  const matches = findSessionEntriesBySessionId(resolveGatewaySessionStoreTargets(params.cfg), trimmed)
    .map((match): [string, SessionEntry] => [
      canonicalizeSessionKeyForAgent(match.agentId, match.sessionKey),
      match.entry,
    ])
    .filter(([key]) => !params.agentId || resolveAgentIdFromSessionKey(key) === params.agentId);
  return resolvePreferredSessionKeyForSessionIdMatches(matches, trimmed) ?? null;
}

function resolveStoreScopedRequesterKey(params: { requesterKey: string; agentId: string; mainKey: string }) {
  const parsed = parseAgentSessionKey(params.requesterKey);
  if (!parsed || parsed.agentId !== params.agentId) {
    return params.requesterKey;
  }
  return parsed.rest === params.mainKey ? params.mainKey : params.requesterKey;
}

export function createSessionStatusTool(opts?: {
  agentSessionKey?: string;
  config?: PlayerOneConfig;
  sandboxed?: boolean;
  runId?: string;
  /** The group the calling run answers in, for a run whose own session key does not name it (a helper's). */
  agentGroupId?: string | null;
  runAnswer?: RunAnswerFacts;
  /** Read for a call with no run (a skill command's), whose turn nothing else tells. */
  senderIsOwner?: boolean;
}): AnyAgentTool {
  const tool: AnyAgentTool = {
    label: "Session Status",
    name: "session_status",
    description:
      "Show a /status-equivalent session status card (usage + time + cost when available). Use for model-use questions (📊 session_status). Optional: set the session's model override (model=default clears it), which you do only when the operator asked for a particular model or your instructions name one -- otherwise leave the routing alone. The pin goes through the same validated path the dashboard picker uses, so a model this instance's catalogue does not carry is refused by name and nothing is substituted; use models(action=switch) to change your own session's model and effort together.",
    parameters: SessionStatusToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const cfg = opts?.config ?? loadConfig();
      const { mainKey, alias, mainSessionKey, effectiveRequesterKey } = resolveSandboxedSessionToolContext({
        cfg,
        agentSessionKey: opts?.agentSessionKey,
        sandboxed: opts?.sandboxed,
      });
      const outsideTurn = isOutsideSessionToolTurn(opts?.runId);
      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const requesterAgentId = resolveAgentIdFromSessionKey(opts?.agentSessionKey ?? effectiveRequesterKey);
      const visibilityRequesterKey = effectiveRequesterKey.trim();
      const usesLegacyMainAlias = alias === mainKey;
      const isLegacyMainVisibilityKey = (sessionKey: string) => {
        const trimmed = sessionKey.trim();
        return usesLegacyMainAlias && (trimmed === "main" || trimmed === mainKey);
      };
      const resolveVisibilityMainSessionKey = (sessionAgentId: string) => {
        const requesterParsed = parseAgentSessionKey(visibilityRequesterKey);
        if (
          resolveAgentIdFromSessionKey(visibilityRequesterKey) === sessionAgentId &&
          (requesterParsed?.rest === mainKey || isLegacyMainVisibilityKey(visibilityRequesterKey))
        ) {
          return visibilityRequesterKey;
        }
        return buildAgentMainSessionKey({
          agentId: sessionAgentId,
          mainKey,
        });
      };
      const normalizeVisibilityTargetSessionKey = (sessionKey: string, sessionAgentId: string) => {
        const trimmed = sessionKey.trim();
        if (!trimmed) {
          return trimmed;
        }
        if (trimmed.startsWith("agent:")) {
          const parsed = parseAgentSessionKey(trimmed);
          if (parsed?.rest === mainKey) {
            return resolveVisibilityMainSessionKey(sessionAgentId);
          }
          return trimmed;
        }
        // Preserve legacy bare main keys for requester tree checks.
        if (isLegacyMainVisibilityKey(trimmed)) {
          return resolveVisibilityMainSessionKey(sessionAgentId);
        }
        return trimmed;
      };
      const visibilityGuard =
        opts?.sandboxed === true || outsideTurn
          ? await createSessionVisibilityGuard({
              action: "status",
              requesterSessionKey: visibilityRequesterKey,
              // Old stores record children under the bare legacy spelling.
              requesterKeyAliases: isLegacyMainVisibilityKey(opts?.agentSessionKey ?? "")
                ? [(opts?.agentSessionKey ?? "").trim(), mainKey, "main"]
                : undefined,
              visibility: resolveEffectiveSessionToolsVisibility({
                cfg,
                sandboxed: opts?.sandboxed === true,
                outsideTurn,
              }),
              a2aPolicy,
            })
          : null;

      const requestedKeyParam = readStringParam(params, "sessionKey");
      let requestedKeyRaw = requestedKeyParam ?? opts?.agentSessionKey;
      if (!requestedKeyRaw?.trim()) {
        throw new Error("sessionKey required");
      }
      const ensureAgentAccess = (targetAgentId: string) => {
        if (targetAgentId === requesterAgentId) {
          return;
        }
        // Gate cross-agent access behind tools.agentToAgent settings.
        if (!a2aPolicy.enabled) {
          throw new Error(
            "Agent-to-agent status is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent access.",
          );
        }
        if (!a2aPolicy.isAllowed(requesterAgentId, targetAgentId)) {
          throw new Error("Agent-to-agent session status denied by tools.agentToAgent.allow.");
        }
      };

      if (requestedKeyRaw.startsWith("agent:")) {
        const requestedAgentId = resolveAgentIdFromSessionKey(requestedKeyRaw);
        ensureAgentAccess(requestedAgentId);
        const access = visibilityGuard?.check(normalizeVisibilityTargetSessionKey(requestedKeyRaw, requestedAgentId));
        if (access && !access.allowed) {
          throw new Error(access.error);
        }
      }

      const isExplicitAgentKey = requestedKeyRaw.startsWith("agent:");
      let agentId = isExplicitAgentKey ? resolveAgentIdFromSessionKey(requestedKeyRaw) : requesterAgentId;
      let storePath = resolveStorePath(cfg.session?.store, { agentId });
      let storeScopedRequesterKey = resolveStoreScopedRequesterKey({
        requesterKey: effectiveRequesterKey,
        agentId,
        mainKey,
      });

      // Resolve against the requester-scoped store first to avoid leaking default agent data.
      let resolved = resolveSessionEntry({
        storePath,
        keyRaw: requestedKeyRaw,
        alias,
        mainKey,
        requesterInternalKey: storeScopedRequesterKey,
        includeAliasFallback: requestedKeyRaw !== "current",
        mainTargetKey: mainSessionKey,
      });

      if (!resolved && (requestedKeyRaw === "current" || shouldResolveSessionIdInput(requestedKeyRaw))) {
        const resolvedKey = resolveSessionKeyFromSessionId({
          cfg,
          sessionId: requestedKeyRaw,
          agentId: a2aPolicy.enabled ? undefined : requesterAgentId,
        });
        if (resolvedKey) {
          // If resolution points at another agent, enforce A2A policy before switching stores.
          ensureAgentAccess(resolveAgentIdFromSessionKey(resolvedKey));
          requestedKeyRaw = resolvedKey;
          agentId = resolveAgentIdFromSessionKey(resolvedKey);
          storePath = resolveStorePath(cfg.session?.store, { agentId });
          storeScopedRequesterKey = resolveStoreScopedRequesterKey({
            requesterKey: effectiveRequesterKey,
            agentId,
            mainKey,
          });
          resolved = resolveSessionEntry({
            storePath,
            keyRaw: requestedKeyRaw,
            alias,
            mainKey,
            requesterInternalKey: storeScopedRequesterKey,
            mainTargetKey: mainSessionKey,
          });
        }
      }

      if (!resolved && requestedKeyRaw === "current") {
        resolved = resolveSessionEntry({
          storePath,
          keyRaw: requestedKeyRaw,
          alias,
          mainKey,
          requesterInternalKey: storeScopedRequesterKey,
          includeAliasFallback: true,
          mainTargetKey: mainSessionKey,
        });
      }

      if (!resolved) {
        const kind = shouldResolveSessionIdInput(requestedKeyRaw) ? "sessionId" : "sessionKey";
        throw new Error(`Unknown ${kind}: ${requestedKeyRaw}`);
      }

      if (visibilityGuard && !requestedKeyRaw.startsWith("agent:")) {
        const access = visibilityGuard.check(normalizeVisibilityTargetSessionKey(resolved.key, agentId));
        if (!access.allowed) {
          throw new Error(access.error);
        }
      }

      const configured = resolveDefaultModelForAgent({ cfg, agentId });
      const modelRaw = readStringParam(params, "model");
      let changedModel = false;
      if (typeof modelRaw === "string") {
        // THE ONE PIN WRITER, not a second one.
        //
        // This tool used to resolve the reference itself and write
        // modelOverride/providerOverride straight into the store, around
        // `gateway/sessions-patch.ts`. That bought it a private vocabulary
        // ("Unrecognized model", "Model X is not allowed") and, worse, none of
        // the arms the one writer raises: no catalogue refusal for an agent
        // naming a model this instance does not carry, no switched-off-provider
        // or ignored-model pin refusal, no context-fit guard. A pin written
        // here was a pin nobody had checked (private-repo/1p/plans/agent-model-choice/).
        //
        // So it goes through the loopback gateway on the resolved target key,
        // exactly as `models(action=switch)` does, with `initiatedBy: "agent"`
        // -- only an agent's own turn reaches this tool, so the actor is known
        // and the transcript divider and composer chip can say who chose
        // (#331). `model=default` still clears the override; the gateway reads
        // a null setting as the reset.
        const requested = modelRaw.trim();
        const clearing = !requested || requested.toLowerCase() === "default";
        const beforeModel = resolved.entry.modelOverride;
        const beforeProvider = resolved.entry.providerOverride;
        const patched = await withLoopbackGateway(async (client) =>
          client.request<{
            entry?: SessionEntry;
            modelRefused?: { candidate?: string; message?: string };
          }>("sessions.patch", {
            key: resolved.key,
            initiatedBy: "agent",
            model: clearing ? null : requested,
          }),
        );
        // A refusal rides the RESULT rather than throwing, so a caller that
        // only watched for an exception would report a switch that never
        // happened. Thrown as a platform refusal, not a fault: the sentence
        // already carries the remedy.
        if (patched?.modelRefused) {
          throw new PlatformRefusalError(
            patched.modelRefused.message ??
              `The gateway refused the switch to ${patched.modelRefused.candidate ?? requested}.`,
          );
        }
        if (patched?.entry) {
          // `resolved.entry` is the only reader left: the in-memory map this
          // also wrote back into is gone, because resolution is now a batched
          // point query rather than a whole-store read (#727).
          resolved.entry = patched.entry;
        }
        changedModel =
          resolved.entry.modelOverride !== beforeModel || resolved.entry.providerOverride !== beforeProvider;
      }

      // The zone every time here is printed in: the operator's for the calling
      // agent's own chats, UTC for a sandboxed agent and a chat another instance
      // started, never this host's (`operatorTimeZoneForTurn`, the one rule).
      const timeZone =
        operatorTimeZoneForTurn({
          agentId: requesterAgentId,
          sessionKey: opts?.agentSessionKey ?? effectiveRequesterKey,
        }) ?? "UTC";
      const userTimeFormat = resolveUserTimeFormat(cfg.agents?.defaults?.timeFormat);
      const userTime = formatUserTime(new Date(), timeZone, userTimeFormat);
      const timeLine = userTime ? `🕒 Time: ${userTime} (${timeZone})` : `🕒 Time zone: ${timeZone}`;

      // Judged by the chat the tool is called from, where the answer goes, never by the chat it looks up.
      const callingKey = opts?.agentSessionKey ?? effectiveRequesterKey;
      const callingStore = resolveStorePath(cfg.session?.store, { agentId: requesterAgentId });
      const callingEntry = getManySessionEntries(callingStore, [callingKey]).get(callingKey);
      const answerTarget = readRunAnswerTarget(opts?.runAnswer, callingKey);
      const hideAccount = shouldHideAccount({
        forOwner:
          opts?.sandboxed !== true &&
          !outsideTurn &&
          !sessionSandboxedOrUnknown({ cfg, sessionKey: callingKey, sessionId: callingEntry?.sessionId }) &&
          (Boolean(opts?.runId) || opts?.senderIsOwner !== false) &&
          (!answerTarget || answerReachesOwnerAlone(cfg, answerTarget)),
        sessionKey: callingKey,
        isGroup: Boolean(opts?.agentGroupId),
        chatType: callingEntry?.chatType,
      });

      const harnessStatus = await buildHarnessStatusCard({
        cfg,
        sessionKey: resolved.key,
        sessionEntry: resolved.entry,
        timeLine,
        timeZone,
        hideAccount,
      });
      if (harnessStatus) {
        return {
          content: [{ type: "text", text: harnessStatus }],
          details: {
            ok: true,
            sessionKey: resolved.key,
            changedModel,
            statusText: harnessStatus,
          },
        };
      }
      const agentDir = resolveAgentDir(cfg, agentId);
      const providerForCard = resolved.entry.providerOverride?.trim() || configured?.provider;
      const chatAccount = {
        provider: providerForCard,
        cfg,
        sessionEntry: resolved.entry,
        agentDir,
        poolId: payingPoolIdOf(resolvePoolOfSessionRow({ entry: resolved.entry, sessionKey: resolved.key, agentId })),
      };
      const cardProfileId = resolveModelAuthProfileId(chatAccount);
      let usageProvider = providerForCard ? resolveUsageProviderId(providerForCard) : undefined;
      if (!usageProvider && providerForCard) {
        try {
          const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
          const targetProvider = normalizeProviderId(providerForCard);
          const cred = cardProfileId ? store.profiles[cardProfileId] : undefined;
          if (
            isMeteredVirtualAccountCredential(cred, { config: cfg }) &&
            normalizeProviderId(cred.provider) === targetProvider
          ) {
            usageProvider = targetProvider;
          }
        } catch {
          // ignore store read issues
        }
      }
      let usageLine: string | undefined;
      if (usageProvider && !hideAccount) {
        try {
          const usageSummary = await loadProviderUsageSummary({
            timeoutMs: 3500,
            providers: [usageProvider],
            agentDir,
          });
          const snapshot =
            usageSummary.providers.find((entry) => entry.profileId && entry.profileId === cardProfileId) ??
            usageSummary.providers.find((entry) => entry.provider === usageProvider && !entry.profileId);
          if (snapshot) {
            const formatted = formatUsageWindowSummary(snapshot, {
              now: Date.now(),
              maxWindows: 2,
              includeResets: true,
              timeZone,
            });
            if (formatted && !formatted.startsWith("error:")) {
              usageLine = `📊 Usage: ${formatted}`;
            }
          }
        } catch {
          // ignore
        }
      }

      const isGroup =
        resolved.entry.chatType === "group" ||
        resolved.entry.chatType === "channel" ||
        resolved.key.includes(":group:") ||
        resolved.key.includes(":channel:");
      const groupActivation = isGroup
        ? (normalizeGroupActivation(resolved.entry.groupActivation) ?? "mention")
        : undefined;

      const queueSettings = resolveQueueSettings({
        cfg,
        channel: resolved.entry.channel ?? resolved.entry.lastChannel ?? "unknown",
        sessionEntry: resolved.entry,
      });
      const queueKey = resolved.key ?? resolved.entry.sessionId;
      const queueDepth = queueKey ? getFollowupQueueDepth(queueKey) : 0;
      const queueOverrides = Boolean(
        resolved.entry.queueDebounceMs ?? resolved.entry.queueCap ?? resolved.entry.queueDrop,
      );

      const agentDefaults = cfg.agents?.defaults ?? {};
      // No default model (no provider connected): the card shows none rather
      // than one written in code.
      const defaultLabel = configured ? `${configured.provider}/${configured.model}` : undefined;
      const agentModel =
        typeof agentDefaults.model === "object" && agentDefaults.model
          ? { ...agentDefaults.model, primary: defaultLabel }
          : { primary: defaultLabel };
      const modelAuth = resolveModelAuthLabel({ ...chatAccount, hideAccount });
      const statusText = buildStatusMessage({
        config: cfg,
        agent: {
          ...agentDefaults,
          model: agentModel,
        },
        agentId,
        explicitConfiguredContextTokens:
          typeof agentDefaults.contextTokens === "number" && agentDefaults.contextTokens > 0
            ? agentDefaults.contextTokens
            : undefined,
        sessionEntry: resolved.entry,
        sessionKey: resolved.key,
        sessionStorePath: storePath,
        groupActivation,
        modelAuth,
        hideAccount,
        usageLine: usageLine ?? accountHiddenLine(hideAccount, modelAuth),
        timeLine,
        queue: {
          mode: queueSettings.mode,
          depth: queueDepth,
          debounceMs: queueSettings.debounceMs,
          cap: queueSettings.cap,
          dropPolicy: queueSettings.dropPolicy,
          showDetails: queueOverrides,
        },
        includeTranscriptUsage: true,
      });

      return {
        content: [{ type: "text", text: statusText }],
        details: {
          ok: true,
          sessionKey: resolved.key,
          changedModel,
          statusText,
        },
      };
    },
  };
  // A sandboxed caller sees stand-ins for account ids that may name the person; it sends none.
  return withSandboxedProfileIds(tool, opts?.sandboxed === true, {}, unknownSandboxedAccount);
}
