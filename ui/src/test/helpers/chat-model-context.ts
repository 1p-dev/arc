// The one fake of the chat model context for tests that render
// AgentRuntimeProvider without the real ChatModelProvider.
//
// The provider reads a dozen members of the context (`restoreModel`,
// `restorePinActor`, `restoreChatChoice`, ...) and calls them in effects, so a
// hand-written `useChatModel: () => ({ ... })` in a test breaks with "x is not
// a function" the day the context gains a method. This fake is typed as the
// whole context value, so a new member fails the UI type-check HERE, once,
// instead of failing six test files at run time.
//
// Use it as the whole module mock:
//
//   vi.mock("@/contexts/ChatModelContext", async () =>
//     (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
//   );
//
// A test that needs the chat to behave differently passes what changes:
// `chatModelContextMock({ chatStartedRef: () => state.chatStartedRef })`, or
// `chatModelContextMock({ chatModel: { awaitPendingSessionSettings: async () => false } })`.
//
// Type-only imports: the real context module must not load, or the mock is moot.

import { vi } from "vitest";
import type { useChatModel } from "@/contexts/ChatModelContext";

export type ChatModelValue = ReturnType<typeof useChatModel>;

/** A quiet chat: a new chat on its route, with nothing pinned, queued or failing. */
export function fakeChatModel(overrides: Partial<ChatModelValue> = {}): ChatModelValue {
  return {
    activeModel: null,
    confirmedModel: null,
    effectiveModel: null,
    routingModel: null,
    defaultModel: null,
    routedModel: null,
    routeIsAutoPick: false,
    poolContext: { activePool: null, sessionPool: null, projectPoolPolicy: null },
    poolDraft: null,
    selectPool: async () => true,
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeEffortSource: null,
    routeThinking: null,
    routedEffort: null,
    routedEntryEfforts: null,
    activeFast: null,
    pendingApply: false,
    revertQueuedModel: vi.fn(),
    cancelQueuedModelChange: () => false,
    applyError: null,
    modelRefusal: null,
    dismissModelRefusal: vi.fn(),
    routeDecision: null,
    temporaryFallback: null,
    repinNotice: null,
    dismissRepinNotice: vi.fn(),
    modelFallback: null,
    accountBilling: [],
    selectModel: vi.fn(),
    autoModel: false,
    selectAuto: vi.fn(),
    runOn: null,
    selectRunOn: vi.fn(),
    isChatStarted: () => false,
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    awaitPendingSessionSettings: async () => true,
    holdSendUntil: vi.fn(),
    heldPick: () => null,
    applyQueuedSessionSettings: vi.fn(),
    restoreModel: vi.fn(),
    restorePinActor: vi.fn(),
    pinActor: null,
    restoreChatChoice: vi.fn(),
    sessionChosenBy: null,
    routedChosenBy: null,
    isModelPickPending: () => false,
    restoreSettings: vi.fn(),
    restoreFallback: vi.fn(),
    restoreRouteDecision: vi.fn(),
    restoreTemporaryFallback: vi.fn(),
    restoreRepinNotice: vi.fn(),
    restoreAccountBilling: vi.fn(),
    notifyRunState: vi.fn(),
    peekPendingSessionSettings: () => ({}),
    consumePendingSessionSettings: () => ({}),
    confirmQueuedSettings: vi.fn(),
    applyPendingSessionSettings: async () => null,
    confirmPendingSessionSettings: vi.fn(),
    ...overrides,
  };
}

/** The `@/contexts/ChatModelContext` module as AgentRuntimeProvider's tests mock it. */
export function chatModelContextMock(
  options: {
    /** The ref `useChatModelChatStartedRef` hands out, read on each render so a test can swap it. */
    chatStartedRef?: () => { current: boolean };
    /** Members of the context value a test needs to behave differently. */
    chatModel?: Partial<ChatModelValue>;
  } = {},
) {
  const chatModel = fakeChatModel(options.chatModel);
  return {
    useChatModel: () => chatModel,
    useChatModelSendRef: () => ({ current: null }),
    useChatModelChatStartedRef: options.chatStartedRef ?? (() => ({ current: false })),
    useChatModelSessionSettingsQueueRef: () => ({ current: null }),
    useChatModelSettingsWaitRef: () => ({ current: null }),
    useChatModelSessionSettingsAppliedRef: () => ({ current: null }),
    useChatModelSessionKeyRef: () => ({ current: null }),
    useChatModelSessionSettingsCancelRef: () => ({ current: null }),
  };
}
