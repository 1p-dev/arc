import { describe, expect, it, vi } from "vitest";
import {
  createChatAudioPlaybackEvents,
  createChatAudioAutoplayState,
  extractAutoplayAudioSources,
  getLatestTurnAutoplaySources,
  reconcileChatAudioAutoplayState,
  type AutoplayMessageLike,
  type ChatAudioAutoplaySnapshot,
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
    latestSources,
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

  it("reads only the latest conversational turn and ignores trailing system notices", () => {
    const messages = [
      assistant(audio("old.mp3")),
      user("Next question"),
      assistant(`${audio("new.mp3")}\n${audio("latest.mp3")}`),
      system("Run completed"),
    ];

    expect(getLatestTurnAutoplaySources(messages)).toEqual(["new.mp3", "latest.mp3"]);
    expect(getLatestTurnAutoplaySources([
      ...messages,
      user("Another question"),
    ])).toEqual([]);
  });

  it("does not select any voice clips while initial history becomes ready", () => {
    const loading = snapshot(["old-a.mp3", "old-b.mp3"], { historyReady: false });
    let state = createChatAudioAutoplayState(loading);

    state = reconcileChatAudioAutoplayState(state, snapshot(["old-a.mp3", "old-b.mp3"]));

    expect(state.targetSource).toBeNull();
  });

  it("selects only the latest newly added voice clip", () => {
    let state = createChatAudioAutoplayState(snapshot(["old.mp3"]));

    state = reconcileChatAudioAutoplayState(
      state,
      snapshot(["old.mp3", "new.mp3", "latest.mp3"]),
    );

    expect(state.targetSource).toBe("latest.mp3");
  });

  it("does not replay the previous voice when a text-only reply becomes latest", () => {
    let state = createChatAudioAutoplayState(snapshot([]));
    state = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(state.targetSource).toBe("voice.mp3");

    state = reconcileChatAudioAutoplayState(state, snapshot([]));
    expect(state.targetSource).toBeNull();
  });

  it("does not replay a previously observed clip after rerender or a new user turn", () => {
    let state = createChatAudioAutoplayState(snapshot(["voice.mp3"]));
    const unchanged = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(unchanged).toBe(state);
    expect(unchanged.targetSource).toBeNull();

    state = reconcileChatAudioAutoplayState(state, snapshot([]));
    expect(state.targetSource).toBeNull();
    state = reconcileChatAudioAutoplayState(state, snapshot(["voice.mp3"]));
    expect(state.targetSource).toBeNull();
  });

  it("treats a session switch as history baseline rather than a playback event", () => {
    let state = createChatAudioAutoplayState(snapshot([]));
    state = reconcileChatAudioAutoplayState(state, snapshot(["fresh.mp3"]));
    expect(state.targetSource).toBe("fresh.mp3");

    state = reconcileChatAudioAutoplayState(
      state,
      snapshot(["other-history.mp3"], { scopeKey: "chat-b" }),
    );
    expect(state.targetSource).toBeNull();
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
});
