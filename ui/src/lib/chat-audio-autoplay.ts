import { createContext } from "react";

interface TextContentPart {
  type?: string;
  text?: unknown;
}

export interface AutoplayMessageLike {
  role: string;
  content: string | readonly TextContentPart[];
}

const AUDIO_TAG_RE = /<audio\b[^>]*>/gi;
const AUTOPLAY_ATTRIBUTE_RE = /\sdata-autoplay(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=[\s/>])/i;
const SRC_ATTRIBUTE_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/** Return autoplay-enabled audio sources in document order. */
export function extractAutoplayAudioSources(text: string): string[] {
  const sources: string[] = [];
  for (const match of text.matchAll(AUDIO_TAG_RE)) {
    const tag = match[0];
    if (!AUTOPLAY_ATTRIBUTE_RE.test(tag)) continue;
    const srcMatch = SRC_ATTRIBUTE_RE.exec(tag);
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (src) sources.push(src);
  }
  return sources;
}

/**
 * Return autoplay sources from the latest conversational turn.
 *
 * Trailing system notices do not change the turn. A newer user turn clears the
 * selection, so an old assistant clip cannot become eligible while the next
 * reply is starting. Only the latest assistant message is inspected, which
 * makes prepending older history irrelevant.
 */
export function getLatestTurnAutoplaySources(
  messages: readonly AutoplayMessageLike[],
): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "system") continue;
    if (message.role !== "assistant") return [];

    const text = typeof message.content === "string"
      ? message.content
      : message.content
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("\n");

    const seen = new Set<string>();
    return extractAutoplayAudioSources(text).filter((source) => {
      if (seen.has(source)) return false;
      seen.add(source);
      return true;
    });
  }
  return [];
}

export interface ChatAudioAutoplayState {
  scopeKey: string;
  historyReady: boolean;
  latestSourcesSignature: string;
  observedSources: ReadonlySet<string>;
  targetSource: string | null;
}

export interface ChatAudioAutoplaySnapshot {
  scopeKey: string;
  historyReady: boolean;
  latestSources: readonly string[];
}

function sourceSignature(sources: readonly string[]): string {
  return JSON.stringify(sources);
}

export function createChatAudioAutoplayState(
  snapshot: ChatAudioAutoplaySnapshot,
): ChatAudioAutoplayState {
  return {
    scopeKey: snapshot.scopeKey,
    historyReady: snapshot.historyReady,
    latestSourcesSignature: sourceSignature(snapshot.latestSources),
    observedSources: new Set(snapshot.latestSources),
    targetSource: null,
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
  const signature = sourceSignature(snapshot.latestSources);

  if (state.scopeKey !== snapshot.scopeKey) {
    return createChatAudioAutoplayState(snapshot);
  }

  if (!snapshot.historyReady) {
    if (!state.historyReady && state.latestSourcesSignature === signature) return state;
    return createChatAudioAutoplayState(snapshot);
  }

  if (!state.historyReady) {
    return createChatAudioAutoplayState(snapshot);
  }

  if (state.latestSourcesSignature === signature) return state;

  const observedSources = new Set(state.observedSources);
  const newlyObserved: string[] = [];
  for (const source of snapshot.latestSources) {
    if (observedSources.has(source)) continue;
    observedSources.add(source);
    newlyObserved.push(source);
  }

  return {
    ...state,
    latestSourcesSignature: signature,
    observedSources,
    targetSource: newlyObserved.at(-1) ?? null,
  };
}

/** Stable source key selected for one-shot autoplay in the current chat. */
export const ChatAudioAutoplayTargetContext = createContext<string | null>(null);

export interface ChatAudioPlaybackEvents {
  readonly scopeKey: string;
  subscribe: (listener: (source: string) => void) => () => void;
  emitEnded: (source: string) => void;
}

/**
 * Per-chat event channel for the natural end of a fresh autoplayed voice reply.
 * It stays outside React state so one playback event does not rerender the
 * complete message tree.
 */
export function createChatAudioPlaybackEvents(scopeKey: string): ChatAudioPlaybackEvents {
  const listeners = new Set<(source: string) => void>();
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
  };
}

export const ChatAudioPlaybackEventsContext = createContext<ChatAudioPlaybackEvents | null>(null);
