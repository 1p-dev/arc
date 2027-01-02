import { resolveAgentConfig, resolveAgentDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { fastModeOnAnswer } from "../../agents/fast-mode-cost.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { harnessChatModelRef } from "../../agents/harness-chat-model/chat-model-check.js";
import { harnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import { isOpenChannelDm } from "../../agents/prompt/operator-section.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox.js";
import { chatIsHosted } from "../../agents/tools/policy/inside-session.js";
import { REFUSAL_STAYS_SENTENCE } from "../../canon/displacement.js";
import { channelCanAnswerAsOperator } from "../../channels/operator/inbound-authority.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { type SessionEntry, upsertSessionStoreEntry } from "../../config/sessions.js";
import { setChatFastMode } from "../../config/sessions/fast-mode-account.js";
import type { ExecAsk, ExecHost, ExecSecurity } from "../../infra/exec-approvals.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import { applyVerboseOverride } from "../../sessions/level-overrides.js";
import { assertSessionFitsCandidateModel, formatModelFitRefusal } from "../../sessions/model-fit-check.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import {
  modelPoolRefusalForOthers,
  resolveModelPoolRefusal,
  resolvePoolOfSessionRow,
} from "../../sessions/model-pool-refusal.js";
import { isSoftwareSessionKey } from "../../sessions/session-key-utils.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { shouldHideAccount } from "../account-visibility.js";
import { formatProviderModelRef } from "../model-runtime.js";
import { ownerAllowFromConfigured } from "../owner-allow-from.js";
import { formatThinkingLevels, reconcileThinkLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import { buildChannelOwnerRefusalText } from "./command-gates.js";
import { maybeHandleHarnessModelDirective } from "./directive-handling.harness-model.js";
import { resolveModelSelectionFromDirective } from "./directive-handling.model-selection.js";
import { maybeHandleModelDirectiveInfo } from "./directive-handling.model.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";
import { maybeHandleQueueDirective } from "./directive-handling.queue-validation.js";
import { answerRefusedPick, refusedPinAnswer } from "./directive-handling.refused-pick.js";
import {
  canChannelSenderEnableFastMode,
  canChannelSenderPickModel,
  canPersistInternalExecDirective,
  formatDirectiveAck,
  formatElevatedRuntimeHint,
  formatElevatedUnavailableText,
  formatExecPersistenceDeniedText,
  enqueueModeSwitchEvents,
  withOptions,
} from "./directive-handling.shared.js";
import type { ElevatedLevel, ReasoningLevel, ThinkLevel } from "./directives.js";

function resolveExecDefaults(params: { cfg: PlayerOneConfig; sessionEntry?: SessionEntry; agentId?: string }): {
  host: ExecHost;
  security: ExecSecurity;
  ask: ExecAsk;
  node?: string;
} {
  const globalExec = params.cfg.tools?.exec;
  const agentExec = params.agentId ? resolveAgentConfig(params.cfg, params.agentId)?.tools?.exec : undefined;
  return {
    host:
      (params.sessionEntry?.execHost as ExecHost | undefined) ??
      (agentExec?.host as ExecHost | undefined) ??
      (globalExec?.host as ExecHost | undefined) ??
      "sandbox",
    security:
      (params.sessionEntry?.execSecurity as ExecSecurity | undefined) ??
      (agentExec?.security as ExecSecurity | undefined) ??
      (globalExec?.security as ExecSecurity | undefined) ??
      "deny",
    ask:
      (params.sessionEntry?.execAsk as ExecAsk | undefined) ??
      (agentExec?.ask as ExecAsk | undefined) ??
      (globalExec?.ask as ExecAsk | undefined) ??
      "on-miss",
    node: params.sessionEntry?.execNode ?? agentExec?.node ?? globalExec?.node,
  };
}

export async function handleDirectiveOnly(params: HandleDirectiveOnlyParams): Promise<ReplyPayload | undefined> {
  const {
    directives,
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
    allowedModelCatalog,
    resetModelOverride,
    provider,
    model,
    initialModelLabel,
    formatModelSwitchEvent,
    currentThinkLevel,
    currentFastMode,
    currentVerboseLevel,
    currentReasoningLevel,
    currentElevatedLevel,
  } = params;
  const activeAgentId = resolveSessionAgentId({
    sessionKey: params.sessionKey,
    config: params.cfg,
  });
  const agentDir = resolveAgentDir(params.cfg, activeAgentId);
  const runtimeIsSandboxed = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
  }).sandboxed;
  const effectiveAccountChat = params.accountChat
    ? { ...params.accountChat, sandboxed: params.accountChat.sandboxed ?? runtimeIsSandboxed }
    : undefined;
  const hideAccountInReply =
    runtimeIsSandboxed || (effectiveAccountChat !== undefined && shouldHideAccount(effectiveAccountChat));
  const shouldHintDirectRuntime = directives.hasElevatedDirective && !runtimeIsSandboxed;
  const allowInternalExecPersistence = canPersistInternalExecDirective({
    surface: params.surface,
    gatewayClientScopes: params.gatewayClientScopes,
    senderIsOwner: params.senderIsOwner,
  });

  const isExternalNonOwner = !isInternalMessageChannel(params.surface) && params.senderIsOwner !== true;
  const ownerRefusalReply = (label: string): ReplyPayload | undefined =>
    params.isGroup ? undefined : { text: buildChannelOwnerRefusalText(label, params.surface) };

  // A chat on a coding harness: its model is its harness's, checked against its own list and handed to its session,
  // as the picker's change is (directive-handling.harness-model.ts); Arc's routing below is for chats Arc runs.
  let harnessDirectives = directives;
  if (sessionEntry?.acp && directives.hasModelDirective) {
    const rawHarnessModel = directives.rawModelDirective?.trim() ?? "";
    const rawHarnessLower = rawHarnessModel.toLowerCase();
    const isReadOnlyHarnessQuery =
      !directives.rawModelProfile?.trim() &&
      (rawHarnessLower === "" || rawHarnessLower === "status" || rawHarnessLower === "list");
    if (isReadOnlyHarnessQuery) {
      harnessDirectives = { ...directives, rawModelDirective: undefined };
    } else if (isExternalNonOwner) {
      if (directives.rawModelProfile?.trim() || ownerAllowFromConfigured(params.cfg.commands?.ownerAllowFrom)) {
        return ownerRefusalReply("/model");
      }
      const models = await harnessChatModels({ cfg: params.cfg, sessionKey, entry: sessionEntry });
      const resolvedRef = models ? harnessChatModelRef(models, rawHarnessModel) : "";
      const slash = resolvedRef.indexOf("/");
      const allowedPick =
        slash > 0 &&
        slash < resolvedRef.length - 1 &&
        canChannelSenderPickModel({
          cfg: params.cfg,
          surface: params.surface,
          senderIsOwner: params.senderIsOwner,
          agentDir,
          provider: resolvedRef.slice(0, slash),
          model: resolvedRef.slice(slash + 1),
          hasNamedAccount: false,
          defaultProvider,
        });
      if (!allowedPick) {
        return ownerRefusalReply("/model");
      }
      harnessDirectives = { ...directives, rawModelDirective: resolvedRef };
    }
  }
  const harnessForOwner =
    params.accountChat?.forOwner ??
    (params.senderIsOwner === true || (params.fromOperator === true && isInternalMessageChannel(params.surface)));
  const harnessDm = externalDirectChatOf(sessionKey);
  const harnessUnownedLocalDm =
    !harnessForOwner &&
    !params.isGroup &&
    sessionEntry?.chatType !== "group" &&
    sessionEntry?.chatType !== "channel" &&
    !runtimeIsSandboxed &&
    !isAgentJailed(activeAgentId, { sessionKey }) &&
    !chatIsHosted({ sessionKey }) &&
    !ownerAllowFromConfigured(params.cfg.commands?.ownerAllowFrom) &&
    Boolean(harnessDm && channelCanAnswerAsOperator(harnessDm.channel) && !isOpenChannelDm(params.cfg, harnessDm));
  const hideHarnessAccount =
    !harnessUnownedLocalDm &&
    (params.isGroup === true ||
      chatIsHosted({ sessionKey }) ||
      isSoftwareSessionKey(sessionKey) ||
      (!harnessForOwner && (isExternalNonOwner || runtimeIsSandboxed)) ||
      shouldHideAccount({
        forOwner: harnessForOwner,
        sessionKey,
        isGroup: params.isGroup,
        chatType: sessionEntry?.chatType,
      }));
  const harnessModel = await maybeHandleHarnessModelDirective({
    cfg: params.cfg,
    sessionKey,
    sessionEntry,
    sessionStore,
    ...(storePath ? { storePath } : {}),
    directives: harnessDirectives,
    ...(params.fromOperator ? { fromOperator: true } : {}),
    ...(hideHarnessAccount ? { hideAccount: true } : {}),
  });
  if (harnessModel) {
    return harnessModel;
  }

  const modelInfo = await maybeHandleModelDirectiveInfo({
    directives,
    cfg: params.cfg,
    agentDir,
    activeAgentId,
    provider,
    model,
    defaultProvider,
    defaultModel,
    aliasIndex,
    allowedModelCatalog,
    resetModelOverride,
    surface: params.surface,
    sessionEntry,
    ...(directives.hasModelDirective
      ? {
          poolId: payingPoolIdOf(resolvePoolOfSessionRow({ entry: sessionEntry, sessionKey, agentId: activeAgentId })),
        }
      : {}),
    accountChat: effectiveAccountChat,
  });
  if (modelInfo) {
    return modelInfo;
  }

  if (
    directives.hasModelDirective &&
    isExternalNonOwner &&
    (ownerAllowFromConfigured(params.cfg.commands?.ownerAllowFrom) || Boolean(directives.rawModelProfile?.trim()))
  ) {
    return ownerRefusalReply("/model");
  }

  const modelResolution = resolveModelSelectionFromDirective({
    directives,
    cfg: params.cfg,
    agentDir,
    defaultProvider,
    defaultModel,
    aliasIndex,
    allowedModelKeys,
    allowedModelCatalog,
    provider,
  });
  if (modelResolution.errorText) {
    return { text: modelResolution.errorText };
  }
  if (modelResolution.refusal) {
    return await answerRefusedPick({
      ...refusedPinAnswer(modelResolution.refusal, effectiveAccountChat),
      chat: params,
      agentId: activeAgentId,
    });
  }
  const modelSelection = modelResolution.modelSelection;
  const profileOverride = modelResolution.profileOverride;

  if (
    isExternalNonOwner &&
    (Boolean(profileOverride) ||
      (modelSelection &&
        !canChannelSenderPickModel({
          cfg: params.cfg,
          surface: params.surface,
          senderIsOwner: params.senderIsOwner,
          agentDir,
          provider: modelSelection.provider,
          model: modelSelection.model,
          hasNamedAccount: Boolean(profileOverride),
          defaultProvider,
        })))
  ) {
    return ownerRefusalReply("/model");
  }

  // Back to the default names no model of its own: routing picks one the pool can run.
  if (modelSelection && !modelSelection.isDefault) {
    const poolRefusal = resolveModelPoolRefusal({
      cfg: params.cfg,
      entry: sessionEntry,
      sessionKey,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      pool: resolvePoolOfSessionRow({ entry: sessionEntry, sessionKey, agentId: activeAgentId }),
      pick: {
        provider: modelSelection.provider,
        model: modelSelection.model,
        ...(profileOverride ? { profileId: profileOverride } : {}),
      },
    });
    if (poolRefusal) {
      // The pool and its accounts are the owner's business: anyone else, or a group, reads that it can't run, not why.
      const hidden = !effectiveAccountChat || shouldHideAccount(effectiveAccountChat);
      const text = hidden ? modelPoolRefusalForOthers(poolRefusal.candidate) : poolRefusal.message;
      const refusal = hidden
        ? {
            ...poolRefusal,
            message: text,
            operatorMessage: poolRefusal.operatorMessage ?? poolRefusal.message,
          }
        : poolRefusal;
      return await answerRefusedPick({
        refusal,
        text: `${text} ${REFUSAL_STAYS_SENTENCE}`,
        chat: params,
        agentId: activeAgentId,
      });
    }
  }

  if (modelSelection) {
    const fitCheck = assertSessionFitsCandidateModel({
      entry: sessionEntry,
      candidateProvider: modelSelection.provider,
      candidateModel: modelSelection.model,
      candidateContextWindow: resolveContextTokensForModel({
        cfg: params.cfg,
        provider: modelSelection.provider,
        model: modelSelection.model,
        allowAsyncLoad: false,
      }),
      currentContextWindow: resolveContextTokensForModel({
        cfg: params.cfg,
        provider,
        model,
        allowAsyncLoad: false,
      }),
    });
    if (!fitCheck.ok) {
      return await answerRefusedPick({
        refusal: fitCheck.refusal,
        text: formatModelFitRefusal(fitCheck.refusal),
        chat: params,
        agentId: activeAgentId,
      });
    }
  }

  const resolvedProvider = modelSelection?.provider ?? provider;
  const resolvedModel = modelSelection?.model ?? model;
  const fastModeState = resolveFastModeState({
    cfg: params.cfg,
    provider: resolvedProvider,
    model: resolvedModel,
    agentId: activeAgentId,
    sessionEntry,
  });
  const effectiveFastMode = directives.fastMode ?? currentFastMode ?? fastModeState.enabled;
  const effectiveFastModeSource = directives.fastMode !== undefined ? "session" : fastModeState.source;

  if (directives.hasThinkDirective && !directives.thinkLevel) {
    // If no argument was provided, show the current level
    if (!directives.rawThinkLevel) {
      const level = currentThinkLevel ?? "off";
      return {
        text: withOptions(`Current thinking level: ${level}.`, formatThinkingLevels(resolvedProvider, resolvedModel)),
      };
    }
    return {
      text: `Unrecognized thinking level "${directives.rawThinkLevel}". Valid levels: ${formatThinkingLevels(resolvedProvider, resolvedModel)}.`,
    };
  }
  if (directives.hasVerboseDirective && !directives.verboseLevel) {
    if (!directives.rawVerboseLevel) {
      const level = currentVerboseLevel ?? "off";
      return {
        text: withOptions(`Current verbose level: ${level}.`, "on, full, off"),
      };
    }
    return {
      text: `Unrecognized verbose level "${directives.rawVerboseLevel}". Valid levels: off, on, full.`,
    };
  }
  if (directives.hasFastDirective && directives.fastMode === undefined) {
    if (!directives.rawFastMode) {
      const sourceSuffix =
        effectiveFastModeSource === "config" ? " (config)" : effectiveFastModeSource === "default" ? " (default)" : "";
      return {
        text: withOptions(`Current fast mode: ${effectiveFastMode ? "on" : "off"}${sourceSuffix}.`, "on, off"),
      };
    }
    return {
      text: `Unrecognized fast mode "${directives.rawFastMode}". Valid levels: on, off.`,
    };
  }
  if (directives.hasReasoningDirective && !directives.reasoningLevel) {
    if (!directives.rawReasoningLevel) {
      const level = currentReasoningLevel ?? "off";
      return {
        text: withOptions(`Current reasoning level: ${level}.`, "on, off, stream"),
      };
    }
    return {
      text: `Unrecognized reasoning level "${directives.rawReasoningLevel}". Valid levels: on, off, stream.`,
    };
  }
  if (directives.hasElevatedDirective && isExternalNonOwner) {
    return ownerRefusalReply("/elevated");
  }
  const hideElevatedDiagnostics =
    params.isGroup === true ||
    (!isInternalMessageChannel(params.surface) && !params.senderIsOwner) ||
    (effectiveAccountChat !== undefined && shouldHideAccount(effectiveAccountChat));
  const elevatedUnavailableReply = () => ({
    text: hideElevatedDiagnostics
      ? "Elevated mode is not available here."
      : formatElevatedUnavailableText({
          runtimeSandboxed: runtimeIsSandboxed,
          failures: params.elevatedFailures,
          sessionKey: params.sessionKey,
        }),
  });
  if (directives.hasElevatedDirective && !directives.elevatedLevel) {
    if (!directives.rawElevatedLevel) {
      if (!elevatedEnabled || !elevatedAllowed) {
        return elevatedUnavailableReply();
      }
      const level = currentElevatedLevel ?? "off";
      return {
        text: [
          withOptions(`Current elevated level: ${level}.`, "on, off, ask, full"),
          shouldHintDirectRuntime ? formatElevatedRuntimeHint() : null,
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    return {
      text: `Unrecognized elevated level "${directives.rawElevatedLevel}". Valid levels: off, on, ask, full.`,
    };
  }
  if (directives.hasElevatedDirective && (!elevatedEnabled || !elevatedAllowed)) {
    return elevatedUnavailableReply();
  }
  if (directives.hasExecDirective) {
    if (!isInternalMessageChannel(params.surface) && !allowInternalExecPersistence) {
      if (params.isGroup) {
        return undefined;
      }
      return { text: formatExecPersistenceDeniedText(params.surface) };
    }
    if (directives.invalidExecHost) {
      return {
        text: `Unrecognized exec host "${directives.rawExecHost ?? ""}". Valid hosts: sandbox, gateway, node.`,
      };
    }
    if (directives.invalidExecSecurity) {
      return {
        text: `Unrecognized exec security "${directives.rawExecSecurity ?? ""}". Valid: deny, allowlist, full.`,
      };
    }
    if (directives.invalidExecAsk) {
      return {
        text: `Unrecognized exec ask "${directives.rawExecAsk ?? ""}". Valid: off, on-miss, always.`,
      };
    }
    if (directives.invalidExecNode) {
      return {
        text: "Exec node requires a value.",
      };
    }
    if (!directives.hasExecOptions) {
      const execDefaults = resolveExecDefaults({
        cfg: params.cfg,
        sessionEntry,
        agentId: activeAgentId,
      });
      const nodeLabel = execDefaults.node ? `node=${execDefaults.node}` : "node=(unset)";
      return {
        text: withOptions(
          `Current exec defaults: host=${execDefaults.host}, security=${execDefaults.security}, ask=${execDefaults.ask}, ${nodeLabel}.`,
          "host=sandbox|gateway|node, security=deny|allowlist|full, ask=off|on-miss|always, node=<id>",
        ),
      };
    }
  }

  const queueAck = maybeHandleQueueDirective({
    directives,
    cfg: params.cfg,
    channel: provider,
    sessionEntry,
  });
  if (queueAck) {
    return queueAck;
  }

  // Clamp-and-notice (operator decision 2026-07-05): a /think level the model
  // does not support snaps to the nearest supported one (the ack says so); an
  // inherited out-of-spec level (e.g. carried across a model switch) is
  // silently reconciled and persisted. Level surface: the curated catalogue's
  // per-model effort spec, generic base list for uncurated models.
  let thinkClampedFrom: ThinkLevel | undefined;
  if (directives.hasThinkDirective && directives.thinkLevel) {
    const reconciled = reconcileThinkLevel({
      level: directives.thinkLevel,
      provider: resolvedProvider,
      model: resolvedModel,
    });
    if (reconciled.changed) {
      thinkClampedFrom = directives.thinkLevel;
      directives.thinkLevel = reconciled.level;
    }
  }

  const nextThinkLevel = directives.hasThinkDirective
    ? directives.thinkLevel
    : ((sessionEntry?.thinkingLevel as ThinkLevel | undefined) ?? currentThinkLevel);
  // Reconcile an INHERITED (not this-message) thinking level only when this
  // message actually switches the model — that is the moment a carried level
  // can newly become out-of-spec against the new model, so clamping + noticing
  // is warranted. Without the modelSelection gate, an unrelated directive-only
  // message (/fast, /verbose, /queue) would rewrite a stale persisted level and
  // emit an unsolicited "Thinking level set to X" notice. A stale level with no
  // model change is still clamped at dispatch time for the run itself
  // (get-reply-run) without mutating/announcing on the unrelated command.
  const inheritedThinkReconcile =
    !directives.hasThinkDirective && nextThinkLevel && Boolean(modelSelection)
      ? reconcileThinkLevel({
          level: nextThinkLevel,
          provider: resolvedProvider,
          model: resolvedModel,
        })
      : undefined;
  const shouldReconcileInheritedThink = Boolean(inheritedThinkReconcile?.changed);

  const prevElevatedLevel =
    currentElevatedLevel ??
    (sessionEntry.elevatedLevel as ElevatedLevel | undefined) ??
    (elevatedAllowed ? ("on" as ElevatedLevel) : ("off" as ElevatedLevel));
  const prevReasoningLevel =
    currentReasoningLevel ?? (sessionEntry.reasoningLevel as ReasoningLevel | undefined) ?? "off";
  let elevatedChanged =
    directives.hasElevatedDirective && directives.elevatedLevel !== undefined && elevatedEnabled && elevatedAllowed;
  const shouldPersistSessionEntry =
    (directives.hasThinkDirective && Boolean(directives.thinkLevel)) ||
    (directives.hasFastDirective && directives.fastMode !== undefined) ||
    (directives.hasVerboseDirective && Boolean(directives.verboseLevel)) ||
    (directives.hasReasoningDirective && Boolean(directives.reasoningLevel)) ||
    (directives.hasElevatedDirective && Boolean(directives.elevatedLevel)) ||
    (directives.hasExecDirective && directives.hasExecOptions && allowInternalExecPersistence) ||
    Boolean(modelSelection) ||
    directives.hasQueueDirective ||
    shouldReconcileInheritedThink;
  if (
    directives.hasFastDirective &&
    directives.fastMode === true &&
    !canChannelSenderEnableFastMode({
      surface: params.surface,
      senderIsOwner: params.senderIsOwner,
      provider: resolvedProvider,
      model: resolvedModel,
      sessionEntry,
    })
  ) {
    return ownerRefusalReply("/fast on");
  }

  const turnedOnFast =
    directives.hasFastDirective && directives.fastMode === true
      ? fastModeOnAnswer({ provider: resolvedProvider, model: resolvedModel, sessionEntry })
      : undefined;
  const savesFastMode =
    directives.hasFastDirective && directives.fastMode !== undefined && turnedOnFast?.hasEffect !== false;
  const fastModeChanged = savesFastMode && directives.fastMode !== currentFastMode;
  let reasoningChanged = directives.hasReasoningDirective && directives.reasoningLevel !== undefined;
  if (shouldPersistSessionEntry) {
    if (directives.hasThinkDirective && directives.thinkLevel) {
      sessionEntry.thinkingLevel = directives.thinkLevel;
    }
    if (savesFastMode) {
      setChatFastMode(sessionEntry, directives.fastMode);
    }
    if (shouldReconcileInheritedThink && inheritedThinkReconcile) {
      sessionEntry.thinkingLevel = inheritedThinkReconcile.level;
    }
    if (directives.hasVerboseDirective && directives.verboseLevel) {
      applyVerboseOverride(sessionEntry, directives.verboseLevel);
    }
    if (directives.hasReasoningDirective && directives.reasoningLevel) {
      if (directives.reasoningLevel === "off") {
        // Persist explicit off so it overrides model-capability defaults.
        sessionEntry.reasoningLevel = "off";
      } else {
        sessionEntry.reasoningLevel = directives.reasoningLevel;
      }
      reasoningChanged = directives.reasoningLevel !== prevReasoningLevel && directives.reasoningLevel !== undefined;
    }
    if (directives.hasElevatedDirective && directives.elevatedLevel) {
      // Unlike other toggles, elevated defaults can be "on".
      // Persist "off" explicitly so `/elevated off` actually overrides defaults.
      sessionEntry.elevatedLevel = directives.elevatedLevel;
      elevatedChanged =
        elevatedChanged || (directives.elevatedLevel !== prevElevatedLevel && directives.elevatedLevel !== undefined);
    }
    if (directives.hasExecDirective && directives.hasExecOptions && allowInternalExecPersistence) {
      if (directives.execHost) {
        sessionEntry.execHost = directives.execHost;
      }
      if (directives.execSecurity) {
        sessionEntry.execSecurity = directives.execSecurity;
      }
      if (directives.execAsk) {
        sessionEntry.execAsk = directives.execAsk;
      }
      if (directives.execNode) {
        sessionEntry.execNode = directives.execNode;
      }
    }
    if (modelSelection) {
      applyModelOverrideToSessionEntry({
        entry: sessionEntry,
        selection: modelSelection,
        profileOverride,
      });
      if (
        isExternalNonOwner &&
        sessionEntry.fastMode === true &&
        !canChannelSenderEnableFastMode({
          surface: params.surface,
          senderIsOwner: params.senderIsOwner,
          provider: modelSelection.provider,
          model: modelSelection.model,
          sessionEntry,
        })
      ) {
        setChatFastMode(sessionEntry, false);
      }
    }
    if (directives.hasQueueDirective && directives.queueReset) {
      delete sessionEntry.queueMode;
      delete sessionEntry.queueDebounceMs;
      delete sessionEntry.queueCap;
      delete sessionEntry.queueDrop;
    } else if (directives.hasQueueDirective) {
      if (directives.queueMode) {
        sessionEntry.queueMode = directives.queueMode;
      }
      if (typeof directives.debounceMs === "number") {
        sessionEntry.queueDebounceMs = directives.debounceMs;
      }
      if (typeof directives.cap === "number") {
        sessionEntry.queueCap = directives.cap;
      }
      if (directives.dropPolicy) {
        sessionEntry.queueDrop = directives.dropPolicy;
      }
    }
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
  }
  if (modelSelection) {
    const nextLabel = formatProviderModelRef(modelSelection.provider, modelSelection.model);
    if (nextLabel !== initialModelLabel) {
      enqueueSystemEvent(formatModelSwitchEvent(nextLabel, modelSelection.alias), {
        sessionKey,
        contextKey: `model:${nextLabel}`,
      });
    }
  }
  enqueueModeSwitchEvents({
    enqueueSystemEvent,
    sessionEntry,
    sessionKey,
    elevatedChanged,
    reasoningChanged,
  });

  const parts: string[] = [];
  if (directives.hasThinkDirective && directives.thinkLevel) {
    const base =
      directives.thinkLevel === "off" ? "Thinking disabled" : `Thinking level set to ${directives.thinkLevel}`;
    parts.push(thinkClampedFrom ? `${base} (${thinkClampedFrom} is not supported on this model).` : `${base}.`);
  }
  if (directives.hasFastDirective && directives.fastMode !== undefined) {
    parts.push(formatDirectiveAck(turnedOnFast?.text ?? "Fast mode disabled."));
  }
  if (directives.hasVerboseDirective && directives.verboseLevel) {
    parts.push(
      directives.verboseLevel === "off"
        ? formatDirectiveAck("Verbose logging disabled.")
        : directives.verboseLevel === "full"
          ? formatDirectiveAck("Verbose logging set to full.")
          : formatDirectiveAck("Verbose logging enabled."),
    );
  }
  if (directives.hasReasoningDirective && directives.reasoningLevel) {
    parts.push(
      directives.reasoningLevel === "off"
        ? formatDirectiveAck("Reasoning visibility disabled.")
        : directives.reasoningLevel === "stream"
          ? formatDirectiveAck("Reasoning stream enabled (Telegram only).")
          : formatDirectiveAck("Reasoning visibility enabled."),
    );
  }
  if (directives.hasElevatedDirective && directives.elevatedLevel) {
    parts.push(
      directives.elevatedLevel === "off"
        ? formatDirectiveAck("Elevated mode disabled.")
        : directives.elevatedLevel === "full"
          ? formatDirectiveAck("Elevated mode set to full (auto-approve).")
          : formatDirectiveAck("Elevated mode set to ask (approvals may still apply)."),
    );
    if (shouldHintDirectRuntime) {
      parts.push(formatElevatedRuntimeHint());
    }
  }
  if (directives.hasExecDirective && directives.hasExecOptions && allowInternalExecPersistence) {
    const execParts: string[] = [];
    if (directives.execHost) {
      execParts.push(`host=${directives.execHost}`);
    }
    if (directives.execSecurity) {
      execParts.push(`security=${directives.execSecurity}`);
    }
    if (directives.execAsk) {
      execParts.push(`ask=${directives.execAsk}`);
    }
    if (directives.execNode) {
      execParts.push(`node=${directives.execNode}`);
    }
    if (execParts.length > 0) {
      parts.push(formatDirectiveAck(`Exec defaults set (${execParts.join(", ")}).`));
    }
  }
  if (directives.hasExecDirective && directives.hasExecOptions && !allowInternalExecPersistence) {
    parts.push(formatDirectiveAck(formatExecPersistenceDeniedText(params.surface)));
  }
  if (shouldReconcileInheritedThink && inheritedThinkReconcile) {
    parts.push(
      `Thinking level set to ${inheritedThinkReconcile.level} (${nextThinkLevel} not supported for ${formatProviderModelRef(resolvedProvider, resolvedModel)}).`,
    );
  }
  if (modelSelection) {
    const label = formatProviderModelRef(modelSelection.provider, modelSelection.model);
    const labelWithAlias = modelSelection.alias ? `${modelSelection.alias} (${label})` : label;
    parts.push(
      modelSelection.isDefault ? `Model reset to default (${labelWithAlias}).` : `Model set to ${labelWithAlias}.`,
    );
    if (profileOverride && !hideAccountInReply) {
      parts.push(`Auth profile set to ${profileOverride}.`);
    }
  }
  if (directives.hasQueueDirective && directives.queueMode) {
    parts.push(formatDirectiveAck(`Queue mode set to ${directives.queueMode}.`));
  } else if (directives.hasQueueDirective && directives.queueReset) {
    parts.push(formatDirectiveAck("Queue mode reset to default."));
  }
  if (directives.hasQueueDirective && typeof directives.debounceMs === "number") {
    parts.push(formatDirectiveAck(`Queue debounce set to ${directives.debounceMs}ms.`));
  }
  if (directives.hasQueueDirective && typeof directives.cap === "number") {
    parts.push(formatDirectiveAck(`Queue cap set to ${directives.cap}.`));
  }
  if (directives.hasQueueDirective && directives.dropPolicy) {
    parts.push(formatDirectiveAck(`Queue drop set to ${directives.dropPolicy}.`));
  }
  if (fastModeChanged) {
    enqueueSystemEvent(`Fast mode ${sessionEntry.fastMode ? "enabled" : "disabled"}.`, {
      sessionKey,
      contextKey: `fast:${sessionEntry.fastMode ? "on" : "off"}`,
    });
  }
  const ack = parts.join(" ").trim();
  if (!ack && directives.hasStatusDirective) {
    return undefined;
  }
  return { text: ack || "OK." };
}
