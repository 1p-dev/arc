import { resolveAgentDir, resolveDefaultAgentId, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import { getPrimedContextWindow } from "../../agents/routing/router.js";
import { curatedContextWindow } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { setChatFastMode } from "../../config/sessions/fast-mode-account.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { releaseSessionCooldownWaitIfModelRoutable } from "../../gateway/session-cooldown-release.js";
import { appendModelFitRefusalSystemEntry } from "../../gateway/system-entry.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { applyVerboseOverride } from "../../sessions/level-overrides.js";
import { assertSessionFitsCandidateModel } from "../../sessions/model-fit-check.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveModelSelectionFromDirective } from "./directive-handling.model-selection.js";
import type { InlineDirectives } from "./directive-handling.parse.js";
import {
  canChannelSenderEnableFastMode,
  canChannelSenderPickModel,
  canPersistInternalExecDirective,
  enqueueModeSwitchEvents,
} from "./directive-handling.shared.js";
import type { ElevatedLevel, ReasoningLevel } from "./directives.js";

export async function persistInlineDirectives(params: {
  directives: InlineDirectives;
  effectiveModelDirective?: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  elevatedEnabled: boolean;
  elevatedAllowed: boolean;
  defaultProvider: string;
  /** The route's model; undefined when the route names none (no provider connected). */
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  allowedModelKeys: Set<string>;
  provider: string;
  model: string;
  initialModelLabel: string;
  formatModelSwitchEvent: (label: string, alias?: string) => string;
  agentCfg: NonNullable<PlayerOneConfig["agents"]>["defaults"] | undefined;
  surface?: string;
  gatewayClientScopes?: string[];
  senderIsOwner?: boolean;
  modelDirectiveAlreadyHandled?: boolean;
}): Promise<{ provider: string; model: string; contextTokens: number }> {
  const {
    directives,
    cfg,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    elevatedEnabled,
    elevatedAllowed,
    defaultProvider,
    defaultModel,
    aliasIndex,
    allowedModelKeys,
    initialModelLabel,
    formatModelSwitchEvent,
    agentCfg,
  } = params;
  let { provider, model } = params;
  const allowInternalExecPersistence = canPersistInternalExecDirective({
    surface: params.surface,
    gatewayClientScopes: params.gatewayClientScopes,
    senderIsOwner: params.senderIsOwner,
  });
  const activeAgentId = sessionKey ? resolveSessionAgentId({ sessionKey, config: cfg }) : resolveDefaultAgentId(cfg);
  const agentDir = params.agentDir ?? resolveAgentDir(cfg, activeAgentId);

  const allowElevatedPersistence = isInternalMessageChannel(params.surface) || params.senderIsOwner === true;
  if (sessionEntry && sessionStore && sessionKey) {
    const prevElevatedLevel =
      (sessionEntry.elevatedLevel as ElevatedLevel | undefined) ??
      (agentCfg?.elevatedDefault as ElevatedLevel | undefined) ??
      (elevatedAllowed ? ("on" as ElevatedLevel) : ("off" as ElevatedLevel));
    const prevReasoningLevel = (sessionEntry.reasoningLevel as ReasoningLevel | undefined) ?? "off";
    let elevatedChanged =
      allowElevatedPersistence &&
      directives.hasElevatedDirective &&
      directives.elevatedLevel !== undefined &&
      elevatedEnabled &&
      elevatedAllowed;
    let reasoningChanged = directives.hasReasoningDirective && directives.reasoningLevel !== undefined;
    let modelPinChanged = false;
    let updated = false;

    if (directives.hasThinkDirective && directives.thinkLevel) {
      sessionEntry.thinkingLevel = directives.thinkLevel;
      updated = true;
    }
    if (directives.hasVerboseDirective && directives.verboseLevel) {
      applyVerboseOverride(sessionEntry, directives.verboseLevel);
      updated = true;
    }
    if (directives.hasReasoningDirective && directives.reasoningLevel) {
      if (directives.reasoningLevel === "off") {
        // Persist explicit off so it overrides model-capability defaults.
        sessionEntry.reasoningLevel = "off";
      } else {
        sessionEntry.reasoningLevel = directives.reasoningLevel;
      }
      reasoningChanged =
        reasoningChanged ||
        (directives.reasoningLevel !== prevReasoningLevel && directives.reasoningLevel !== undefined);
      updated = true;
    }
    if (
      allowElevatedPersistence &&
      directives.hasElevatedDirective &&
      directives.elevatedLevel &&
      elevatedEnabled &&
      elevatedAllowed
    ) {
      // Persist "off" explicitly so inline `/elevated off` overrides defaults.
      sessionEntry.elevatedLevel = directives.elevatedLevel;
      elevatedChanged =
        elevatedChanged || (directives.elevatedLevel !== prevElevatedLevel && directives.elevatedLevel !== undefined);
      updated = true;
    }
    if (directives.hasExecDirective && directives.hasExecOptions && allowInternalExecPersistence) {
      if (directives.execHost) {
        sessionEntry.execHost = directives.execHost;
        updated = true;
      }
      if (directives.execSecurity) {
        sessionEntry.execSecurity = directives.execSecurity;
        updated = true;
      }
      if (directives.execAsk) {
        sessionEntry.execAsk = directives.execAsk;
        updated = true;
      }
      if (directives.execNode) {
        sessionEntry.execNode = directives.execNode;
        updated = true;
      }
    }

    const modelDirective =
      !params.modelDirectiveAlreadyHandled && directives.hasModelDirective && params.effectiveModelDirective
        ? params.effectiveModelDirective
        : undefined;
    if (modelDirective) {
      const modelResolution = resolveModelSelectionFromDirective({
        directives: {
          ...directives,
          hasModelDirective: true,
          rawModelDirective: modelDirective,
        },
        cfg,
        agentDir,
        defaultProvider,
        defaultModel,
        aliasIndex,
        allowedModelKeys,
        allowedModelCatalog: [],
        provider,
      });
      if (
        modelResolution.modelSelection &&
        canChannelSenderPickModel({
          cfg,
          surface: params.surface,
          senderIsOwner: params.senderIsOwner,
          agentDir,
          provider: modelResolution.modelSelection.provider,
          model: modelResolution.modelSelection.model,
          hasNamedAccount: Boolean(modelResolution.profileOverride || directives.rawModelProfile?.trim()),
          defaultProvider,
        })
      ) {
        // Guard: refuse the switch when the candidate's known context window
        // can't hold the current thread under the shared model-fit policy.
        //
        // candidateContextWindow uses the live runtime cache; unknown windows
        // (cache miss on first touch) are allowed -- see model-fit-check.ts.
        const candidateProvider = modelResolution.modelSelection.provider;
        const candidateModel = modelResolution.modelSelection.model;
        const fitCheck = assertSessionFitsCandidateModel({
          entry: sessionEntry,
          candidateProvider,
          candidateModel,
          candidateContextWindow: resolveContextTokensForModel({
            cfg,
            provider: candidateProvider,
            model: candidateModel,
            allowAsyncLoad: false,
          }),
          currentContextWindow: resolveContextTokensForModel({
            cfg,
            provider,
            model,
            allowAsyncLoad: false,
          }),
        });
        if (!fitCheck.ok) {
          const appended = await appendModelFitRefusalSystemEntry({
            sessionKey,
            refusal: fitCheck.refusal,
            sessionEntry,
            ...(storePath ? { storePath } : {}),
            agentId: activeAgentId,
          });
          if (!appended.ok) {
            throw new Error(`Failed to persist model refusal: ${appended.error}`);
          }
          // Skip the override entirely: session keeps the prior model.
        } else {
          const { updated: modelUpdated } = applyModelOverrideToSessionEntry({
            entry: sessionEntry,
            selection: modelResolution.modelSelection,
            profileOverride: modelResolution.profileOverride,
          });
          if (
            !isInternalMessageChannel(params.surface) &&
            params.senderIsOwner !== true &&
            sessionEntry.fastMode === true &&
            !canChannelSenderEnableFastMode({
              surface: params.surface,
              senderIsOwner: params.senderIsOwner,
              provider: candidateProvider,
              model: candidateModel,
              sessionEntry,
            })
          ) {
            setChatFastMode(sessionEntry, false);
            updated = true;
          }
          provider = modelResolution.modelSelection.provider;
          model = modelResolution.modelSelection.model;
          const nextLabel = `${provider}/${model}`;
          if (nextLabel !== initialModelLabel) {
            enqueueSystemEvent(formatModelSwitchEvent(nextLabel, modelResolution.modelSelection.alias), {
              sessionKey,
              contextKey: `model:${nextLabel}`,
            });
          }
          updated = updated || modelUpdated;
          modelPinChanged = modelPinChanged || modelUpdated;
        }
      }
    }
    if (directives.hasQueueDirective && directives.queueReset) {
      delete sessionEntry.queueMode;
      delete sessionEntry.queueDebounceMs;
      delete sessionEntry.queueCap;
      delete sessionEntry.queueDrop;
      updated = true;
    }

    if (updated) {
      sessionEntry.updatedAt = Date.now();
      sessionStore[sessionKey] = sessionEntry;
      if (storePath) {
        await upsertSessionStoreEntry({
          storePath,
          sessionKey,
          entry: sessionEntry,
          preserveLoadState: true,
        });
      }
      if (modelPinChanged) {
        await releaseSessionCooldownWaitIfModelRoutable({
          cfg,
          sessionKey,
          entry: sessionEntry,
          provider,
          model,
        }).catch(() => false);
      }
      enqueueModeSwitchEvents({
        enqueueSystemEvent,
        sessionEntry,
        sessionKey,
        elevatedChanged,
        reasoningChanged,
      });
    }
  }

  // This return value is what gets PERSISTED as the session's contextTokens,
  // and the context gauge divides by it. `agents.defaults.contextTokens` is a
  // CAP -- its own declaration says so, and the runner applies it as one -- so
  // it must not stand in for the model's window. Reading it as an override
  // here made every session on a capped instance record the cap whatever model
  // served it, which is what the gauge then reported (#573).
  // The curated catalogue is the single source of model data, and its own
  // contract says `contextWindow` "records the limit actually served on that
  // provider surface. The same model may have different OpenAI API and ChatGPT
  // Codex windows." So the window must be read PROVIDER-QUALIFIED.
  //
  // The general lookup ends in a BARE model-id cache, which cannot tell two
  // providers apart, and eight curated ids exist under two providers with
  // different windows (one row: openai 1,050,000, openai-codex 372,000). A
  // codex-served session resolved openai's number (#573).
  // `curatedContextWindow` is a synchronous catalogue fact -- no priming, no
  // discovery -- so it answers on a cold session's first turn, which the
  // primed-catalogue route did not. An uncurated model still falls through to
  // config and discovery, which is the right source for a provider the
  // operator added themselves.
  const modelContextWindow =
    resolveContextTokensForModel({
      cfg,
      provider,
      model,
      catalogContextTokens: curatedContextWindow(provider, model) ?? getPrimedContextWindow(provider, model), // secret-scan-ok -- token count
      allowAsyncLoad: false,
    }) ?? DEFAULT_CONTEXT_TOKENS;
  const contextTokensCap = agentCfg?.contextTokens;
  const persistedContextTokens =
    typeof contextTokensCap === "number" && contextTokensCap > 0 && contextTokensCap < modelContextWindow
      ? contextTokensCap
      : modelContextWindow;
  return {
    provider,
    model,
    contextTokens: persistedContextTokens,
  };
}
