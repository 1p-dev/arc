import { createContext } from "react";

interface TextContentPart {
  type?: string;
  text?: unknown;
}

export interface AutoplayMessageLike {
  role: string;
  content: string | readonly TextContentPart[];
}

export const AGENT_AUDIO_AUTOPLAY_GROUP = "agent-audio";

export type ChatAudioAutoplaySourcesByGroup = Readonly<
  Record<string, readonly string[]>
>;

export type ChatAudioAutoplayTargetsByGroup = Readonly<
  Record<string, string | null>
>;

export interface ChatReplyCompletion {
  messageId: string;
  audioSource: string | null;
}

export interface ChatReplyContinuationSnapshot {
  scopeKey: string;
  historyReady: boolean;
  isRunning: boolean;
  completionRevision: number;
  latestAssistantId: string | null;
  audioSource: string | null;
}

export interface ChatReplyContinuationState {
  scopeKey: string;
  historyReady: boolean;
  latestAssistantId: string | null;
  pendingAssistantId: string | null;
  pendingAfterRevision: number | null;
  target: ChatReplyCompletion | null;
}

const AUDIO_TAG_RE = /<audio\b[^>]*>/gi;
const AUTOPLAY_ATTRIBUTE_RE = /\sdata-autoplay(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=[\s/>])/i;
const AUTOPLAY_GROUP_ATTRIBUTE_RE = /\sdata-autoplay-group\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const SRC_ATTRIBUTE_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

interface GroupedAutoplayAudioSource {
  groupKey: string;
  source: string;
}

function extractGroupedAutoplayAudioSources(text: string): GroupedAutoplayAudioSource[] {
  const sources: GroupedAutoplayAudioSource[] = [];
  for (const match of text.matchAll(AUDIO_TAG_RE)) {
    const tag = match[0];
    if (!AUTOPLAY_ATTRIBUTE_RE.test(tag)) continue;
    const srcMatch = SRC_ATTRIBUTE_RE.exec(tag);
    const source = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (!source) continue;
    const groupMatch = AUTOPLAY_GROUP_ATTRIBUTE_RE.exec(tag);
    const explicitGroup = groupMatch?.[1] ?? groupMatch?.[2] ?? groupMatch?.[3];
    sources.push({
      groupKey: explicitGroup?.trim() || AGENT_AUDIO_AUTOPLAY_GROUP,
      source,
    });
  }
  return sources;
}

/** Return autoplay-enabled audio sources in document order. */
export function extractAutoplayAudioSources(text: string): string[] {
  return extractGroupedAutoplayAudioSources(text).map(({ source }) => source);
}

/**
 * Return the latest source set for each independently advancing autoplay
 * group. Operator and system messages do not advance `agent-audio`, so a
 * pending assistant clip remains eligible while a later operator recording is
 * uploaded. The next assistant message still replaces the group's source set,
 * including with an empty set for a text-only reply.
 */
export function getLatestAutoplaySourcesByGroup(
  messages: readonly AutoplayMessageLike[],
): ChatAudioAutoplaySourcesByGroup {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;

    const text = typeof message.content === "string"
      ? message.content
      : message.content
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("\n");

    const sourcesByGroup: Record<string, string[]> = {
      [AGENT_AUDIO_AUTOPLAY_GROUP]: [],
    };
    const seenByGroup = new Map<string, Set<string>>();
    for (const { groupKey, source } of extractGroupedAutoplayAudioSources(text)) {
      const seen = seenByGroup.get(groupKey) ?? new Set<string>();
      if (seen.has(source)) continue;
      seen.add(source);
      seenByGroup.set(groupKey, seen);
      (sourcesByGroup[groupKey] ??= []).push(source);
    }
    return sourcesByGroup;
  }
  return { [AGENT_AUDIO_AUTOPLAY_GROUP]: [] };
}

export interface ChatAudioAutoplayGroupState {
  latestSourcesSignature: string;
  observedSources: ReadonlySet<string>;
  targetSource: string | null;
}

export interface ChatAudioAutoplayState {
  scopeKey: string;
  historyReady: boolean;
  groups: Readonly<Record<string, ChatAudioAutoplayGroupState>>;
}

export interface ChatAudioAutoplaySnapshot {
  scopeKey: string;
  historyReady: boolean;
  sourcesByGroup: ChatAudioAutoplaySourcesByGroup;
}

function sourceSignature(sources: readonly string[]): string {
  return JSON.stringify(sources);
}

export function createChatAudioAutoplayState(
  snapshot: ChatAudioAutoplaySnapshot,
): ChatAudioAutoplayState {
  const groups: Record<string, ChatAudioAutoplayGroupState> = {};
  for (const [groupKey, sources] of Object.entries(snapshot.sourcesByGroup)) {
    groups[groupKey] = {
      latestSourcesSignature: sourceSignature(sources),
      observedSources: new Set(sources),
      targetSource: null,
    };
  }

  return {
    scopeKey: snapshot.scopeKey,
    historyReady: snapshot.historyReady,
    groups,
  };
}

/**
 * Select exactly one newly observed source after authoritative history has
 * loaded. History and session changes establish a baseline; they never produce
 * a target. Repeated renders of the same source return the same state object.
 */
export function reconcileChatAudioAutoplayState(
  state: ChatAudioAutoplayState,
  snapshot: ChatAudioAutoplaySnapshot,
): ChatAudioAutoplayState {
  if (state.scopeKey !== snapshot.scopeKey) {
    return createChatAudioAutoplayState(snapshot);
  }

  if (!snapshot.historyReady) {
    if (!state.historyReady && groupSourcesMatch(state.groups, snapshot.sourcesByGroup)) {
      return state;
    }
    return createChatAudioAutoplayState(snapshot);
  }

  if (!state.historyReady) {
    return createChatAudioAutoplayState(snapshot);
  }

  const groupKeys = new Set([
    ...Object.keys(state.groups),
    ...Object.keys(snapshot.sourcesByGroup),
  ]);
  let changed = false;
  const groups: Record<string, ChatAudioAutoplayGroupState> = {};

  for (const groupKey of groupKeys) {
    const sources = snapshot.sourcesByGroup[groupKey] ?? [];
    const signature = sourceSignature(sources);
    const current = state.groups[groupKey];
    if (current?.latestSourcesSignature === signature) {
      groups[groupKey] = current;
      continue;
    }

    changed = true;
    const observedSources = new Set(current?.observedSources);
    const newlyObserved: string[] = [];
    for (const source of sources) {
      if (observedSources.has(source)) continue;
      observedSources.add(source);
      newlyObserved.push(source);
    }
    groups[groupKey] = {
      latestSourcesSignature: signature,
      observedSources,
      targetSource: newlyObserved.at(-1) ?? null,
    };
  }

  if (!changed) return state;
  return {
    ...state,
    groups,
  };
}

function groupSourcesMatch(
  groups: Readonly<Record<string, ChatAudioAutoplayGroupState>>,
  sourcesByGroup: ChatAudioAutoplaySourcesByGroup,
): boolean {
  const groupKeys = new Set([
    ...Object.keys(groups),
    ...Object.keys(sourcesByGroup),
  ]);
  for (const groupKey of groupKeys) {
    if (
      groups[groupKey]?.latestSourcesSignature !==
      sourceSignature(sourcesByGroup[groupKey] ?? [])
    ) {
      return false;
    }
  }
  return true;
}

export function getChatAudioAutoplayTargets(
  state: ChatAudioAutoplayState,
): ChatAudioAutoplayTargetsByGroup {
  const targets: Record<string, string | null> = {};
  for (const [groupKey, group] of Object.entries(state.groups)) {
    targets[groupKey] = group.targetSource;
  }
  return targets;
}

/** Establish the current transcript as a baseline without continuing it. */
export function createChatReplyContinuationState(
  snapshot: ChatReplyContinuationSnapshot,
): ChatReplyContinuationState {
  return {
    scopeKey: snapshot.scopeKey,
    historyReady: snapshot.historyReady,
    latestAssistantId: snapshot.latestAssistantId,
    pendingAssistantId: null,
    pendingAfterRevision: null,
    target: null,
  };
}

/**
 * Select a newly completed assistant reply. A reply first observed whilst the
 * run is active remains pending until the authoritative post-run transcript is
 * applied. History and chat changes only establish a baseline, so reopening a
 * session never starts the mic.
 */
export function reconcileChatReplyContinuationState(
  state: ChatReplyContinuationState,
  snapshot: ChatReplyContinuationSnapshot,
): ChatReplyContinuationState {
  if (state.scopeKey !== snapshot.scopeKey) {
    return createChatReplyContinuationState(snapshot);
  }
  if (!snapshot.historyReady) {
    if (
      !state.historyReady &&
      state.latestAssistantId === snapshot.latestAssistantId &&
      state.pendingAssistantId === null &&
      state.pendingAfterRevision === null &&
      state.target === null
    ) {
      return state;
    }
    return createChatReplyContinuationState(snapshot);
  }
  if (!state.historyReady) {
    return createChatReplyContinuationState(snapshot);
  }

  if (state.latestAssistantId !== snapshot.latestAssistantId) {
    if (!snapshot.latestAssistantId) {
      return {
        ...state,
        latestAssistantId: null,
        pendingAssistantId: null,
        pendingAfterRevision: null,
        target: null,
      };
    }
    if (snapshot.isRunning) {
      return {
        ...state,
        latestAssistantId: snapshot.latestAssistantId,
        pendingAssistantId: snapshot.latestAssistantId,
        pendingAfterRevision: snapshot.completionRevision,
        target: null,
      };
    }
    return {
      ...state,
      latestAssistantId: snapshot.latestAssistantId,
      pendingAssistantId: null,
      pendingAfterRevision: null,
      target: {
        messageId: snapshot.latestAssistantId,
        audioSource: snapshot.audioSource,
      },
    };
  }

  if (
    state.pendingAssistantId === snapshot.latestAssistantId &&
    state.pendingAfterRevision !== null &&
    snapshot.latestAssistantId !== null &&
    !snapshot.isRunning &&
    snapshot.completionRevision > state.pendingAfterRevision
  ) {
    return {
      ...state,
      pendingAssistantId: null,
      pendingAfterRevision: null,
      target: {
        messageId: snapshot.latestAssistantId,
        audioSource: snapshot.audioSource,
      },
    };
  }

  return state;
}

/** Stable source keys selected for one-shot autoplay in the current chat. */
export const ChatAudioAutoplayTargetsContext =
  createContext<ChatAudioAutoplayTargetsByGroup>({});

export interface ChatAudioPlaybackEvents {
  readonly scopeKey: string;
  subscribe: (listener: (source: string) => void) => () => void;
  emitEnded: (source: string) => void;
  subscribeReplyComplete: (
    listener: (completion: ChatReplyCompletion) => void,
  ) => () => void;
  emitReplyComplete: (completion: ChatReplyCompletion) => void;
}

/**
 * Per-chat event channel for the natural end of a fresh autoplayed voice reply.
 * It stays outside React state so one playback event does not rerender the
 * complete message tree.
 */
export function createChatAudioPlaybackEvents(scopeKey: string): ChatAudioPlaybackEvents {
  const listeners = new Set<(source: string) => void>();
  const replyListeners = new Set<(completion: ChatReplyCompletion) => void>();
  return {
    scopeKey,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitEnded(source) {
      for (const listener of [...listeners]) listener(source);
    },
    subscribeReplyComplete(listener) {
      replyListeners.add(listener);
      return () => {
        replyListeners.delete(listener);
      };
    },
    emitReplyComplete(completion) {
      for (const listener of [...replyListeners]) listener(completion);
    },
  };
}

export const ChatAudioPlaybackEventsContext = createContext<ChatAudioPlaybackEvents | null>(null);
