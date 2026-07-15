import { describe, expect, it, vi } from "vitest";
import {
  AGENT_AUDIO_AUTOPLAY_GROUP,
  createChatAudioPlaybackEvents,
  createChatAudioAutoplayState,
  createChatReplyContinuationState,
  extractAutoplayAudioSources,
  getChatAudioAutoplayTargets,
  getLatestAutoplaySourcesByGroup,
  reconcileChatAudioAutoplayState,
  reconcileChatReplyContinuationState,
  type AutoplayMessageLike,
  type ChatAudioAutoplaySnapshot,
  type ChatReplyContinuationSnapshot,
} from "@/lib/chat-audio-autoplay";

const audio = (source: string) =>
  `<audio controls data-compact="1" data-autoplay="1" src="${source}"></audio>`;

const assistant = (content: string): AutoplayMessageLike => ({
  role: "assistant",
  content: [{ type: "text", text: content }],
});

const user = (content: string): AutoplayMessageLike => ({ role: "user", content });
const system = (content: string): AutoplayMessageLike => ({ role: "system", content });

function snapshot(
  latestSources: readonly string[],
  overrides: Partial<ChatAudioAutoplaySnapshot> = {},
): ChatAudioAutoplaySnapshot {
  return {
    scopeKey: "chat-a",
    historyReady: true,
    sourcesByGroup: { [AGENT_AUDIO_AUTOPLAY_GROUP]: latestSources },
    ...overrides,
  };
}

function targetSource(
  state: ReturnType<typeof createChatAudioAutoplayState>,
  groupKey = AGENT_AUDIO_AUTOPLAY_GROUP,
): string | null | undefined {
  return state.groups[groupKey]?.targetSource;
}

function replySnapshot(
  overrides: Partial<ChatReplyContinuationSnapshot> = {},
): ChatReplyContinuationSnapshot {
  return {
    scopeKey: "chat-a",
    historyReady: true,
    isRunning: false,
    completionRevision: 0,
    latestAssistantId: null,
    audioSource: null,
    ...overrides,
  };
}

describe("chat audio autoplay", () => {
  it("extracts only opted-in audio sources in document order", () => {
    expect(extractAutoplayAudioSources([
      "<audio controls src='manual.mp3'></audio>",
      "<audio src='first.mp3' data-autoplay></audio>",
      "<audio data-autoplay=\"1\" data-caption=\"Hello\" src=second.mp3></audio>",
    ].join("\n"))).toEqual(["first.mp3", "second.mp3"]);
  });

  it("reads the latest assistant group update across newer operator messages", () => {
    const messages = [
      assistant(audio("old.mp3")),
      user("Next question"),
      assistant(`${audio("new.mp3")}\n${audio("latest.mp3")}`),
      system("Run completed"),
    ];

    expect(getLatestAutoplaySourcesByGroup(messages)).toEqual({
      [AGENT_AUDIO_AUTOPLAY_GROUP]: ["new.mp3", "latest.mp3"],
    });
    expect(getLatestAutoplaySourcesByGroup([
      ...messages,
      user('<audio controls src="operator.webm"></audio>'),
    ])).toEqual({
      [AGENT_AUDIO_AUTOPLAY_GROUP]: ["new.mp3", "latest.mp3"],
    });
    expect(getLatestAutoplaySourcesByGroup([
      ...messages,
      user("Another question"),
      assistant("A text-only reply"),
    ])).toEqual({ [AGENT_AUDIO_AUTOPLAY_GROUP]: [] });
  });

  it("routes explicitly grouped audio without sharing the agent target", () => {
    const groupedAudio = [
      audio("agent.mp3"),
      '<audio data-autoplay="1" data-autoplay-group="alert-audio" src="alert.mp3"></audio>',
    ].join("\n");

    expect(getLatestAutoplaySourcesByGroup([assistant(groupedAudio)])).toEqual({
      [AGENT_AUDIO_AUTOPLAY_GROUP]: ["agent.mp3"],
      "alert-audio": ["alert.mp3"],
    });
  });

  it("does not select any voice clips while initial history becomes ready", () => {
    const loading = snapshot(["old-a.mp3", "old-b.mp3"], { historyReady: false });
    let state = createChatAudioAutoplayState(loading);

    state = reconcileChatAudioAutoplayState(state, snapshot(["old-a.mp3", "old-b.mp3"]));

    expect(targetSource(state)).toBeNull();
  });

  it("selects only the latest newly added voice clip", () => {
    let state = createChatAudioAutoplayState(snapshot(["old.mp3"]));

    state = reconcileChatAudioAutoplayState(
      state,
      snapshot(["old.mp3", "new.mp3", "latest.mp3"]),
    );

    expect(targetSource(state)).toBe("latest.mp3");
  });

  it("keeps pending agent audio selected when a newer operator recording arrives", () => {
    const initialMessages = [user("Please say this")];
    let state = createChatAudioAutoplayState({
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: getLatestAutoplaySourcesByGroup(initialMessages),
    });

    const withAgentAudio = [...initialMessages, assistant(audio("agent.mp3"))];
    state = reconcileChatAudioAutoplayState(state, {
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: getLatestAutoplaySourcesByGroup(withAgentAudio),
    });
    expect(targetSource(state)).toBe("agent.mp3");

    const withOperatorAudio = [
      ...withAgentAudio,
      user('<audio controls src="operator.webm"></audio>'),
    ];
    const afterOperatorAudio = reconcileChatAudioAutoplayState(state, {
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: getLatestAutoplaySourcesByGroup(withOperatorAudio),
    });

    expect(afterOperatorAudio).toBe(state);
    expect(targetSource(afterOperatorAudio)).toBe("agent.mp3");
  });

  it("updates autoplay targets independently by key group", () => {
    let state = createChatAudioAutoplayState({
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: {
        [AGENT_AUDIO_AUTOPLAY_GROUP]: [],
        "operator-audio": [],
      },
    });
    state = reconcileChatAudioAutoplayState(state, {
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: {
        [AGENT_AUDIO_AUTOPLAY_GROUP]: ["agent.mp3"],
        "operator-audio": [],
      },
    });
    state = reconcileChatAudioAutoplayState(state, {
      scopeKey: "chat-a",
      historyReady: true,
      sourcesByGroup: {
        [AGENT_AUDIO_AUTOPLAY_GROUP]: ["agent.mp3"],
        "operator-audio": ["operator.webm"],
      },
    });

    expect(getChatAudioAutoplayTargets(state)).toEqual({
      [AGENT_AUDIO_AUTOPLAY_GROUP]: "agent.mp3",
      "operator-audio": "operator.webm",
    });
  });

  it("does not replay the previous voice when a text-only reply becomes latest", () => {
    let state = createChatAudioAutoplayState(snapshot([]));
    state = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(targetSource(state)).toBe("voice.mp3");

    state = reconcileChatAudioAutoplayState(state, snapshot([]));
    expect(targetSource(state)).toBeNull();
  });

  it("does not replay a previously observed clip after rerender or group reset", () => {
    let state = createChatAudioAutoplayState(snapshot(["voice.mp3"]));
    const unchanged = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(unchanged).toBe(state);
    expect(targetSource(unchanged)).toBeNull();

    state = reconcileChatAudioAutoplayState(state, snapshot([]));
    expect(targetSource(state)).toBeNull();
    state = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(targetSource(state)).toBeNull();
  });

  it("treats a session switch as history baseline rather than a playback event", () => {
    let state = createChatAudioAutoplayState(snapshot([]));
    state = reconcileChatAudioAutoplayState(state, snapshot(["fresh.mp3"]));
    expect(targetSource(state)).toBe("fresh.mp3");

    state = reconcileChatAudioAutoplayState(
      state,
      snapshot(["other-history.mp3"], { scopeKey: "chat-b" }),
    );
    expect(targetSource(state)).toBeNull();
  });

  it("publishes natural playback completion only to current subscribers", () => {
    const events = createChatAudioPlaybackEvents("chat-a");
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = events.subscribe(first);
    events.subscribe(second);

    events.emitEnded("first.mp3");
    unsubscribeFirst();
    events.emitEnded("second.mp3");

    expect(events.scopeKey).toBe("chat-a");
    expect(first).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledWith("first.mp3");
    expect(second.mock.calls).toEqual([["first.mp3"], ["second.mp3"]]);
  });

  it("publishes fresh text replies only after they are complete", () => {
    let state = createChatReplyContinuationState(replySnapshot({
      latestAssistantId: "history-reply",
    }));
    expect(state.target).toBeNull();

    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "fresh-reply",
      isRunning: true,
    }));
    expect(state.target).toBeNull();

    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "fresh-reply",
    }));
    expect(state.target).toBeNull();

    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "fresh-reply",
      completionRevision: 1,
    }));
    expect(state.target).toEqual({
      messageId: "fresh-reply",
      audioSource: null,
    });
  });

  it("keeps the reply baseline stable whilst initial history is loading", () => {
    const loading = replySnapshot({
      historyReady: false,
      latestAssistantId: "history-reply",
    });
    const state = createChatReplyContinuationState(loading);

    expect(reconcileChatReplyContinuationState(state, loading)).toBe(state);
  });

  it("marks a completed reply with its fresh autoplay source", () => {
    let state = createChatReplyContinuationState(replySnapshot());
    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "spoken-reply",
      audioSource: "reply.mp3",
    }));

    expect(state.target).toEqual({
      messageId: "spoken-reply",
      audioSource: "reply.mp3",
    });
    expect(reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "spoken-reply",
      audioSource: "reply.mp3",
    }))).toBe(state);
  });

  it("waits for the authoritative transcript before classifying reply audio", () => {
    let state = createChatReplyContinuationState(replySnapshot());
    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "spoken-reply",
      isRunning: true,
    }));
    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "spoken-reply",
    }));
    expect(state.target).toBeNull();

    state = reconcileChatReplyContinuationState(state, replySnapshot({
      latestAssistantId: "spoken-reply",
      completionRevision: 1,
      audioSource: "reply.mp3",
    }));
    expect(state.target).toEqual({
      messageId: "spoken-reply",
      audioSource: "reply.mp3",
    });
  });

  it("publishes fresh reply completions on the chat-scoped event channel", () => {
    const events = createChatAudioPlaybackEvents("chat-a");
    const listener = vi.fn();
    const unsubscribe = events.subscribeReplyComplete(listener);

    events.emitReplyComplete({ messageId: "reply-a", audioSource: null });
    unsubscribe();
    events.emitReplyComplete({ messageId: "reply-b", audioSource: "reply.mp3" });

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({ messageId: "reply-a", audioSource: null });
  });
});
