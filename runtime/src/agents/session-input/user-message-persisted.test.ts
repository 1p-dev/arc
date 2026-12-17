import { afterEach, describe, expect, it } from "vitest";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { onUserMessagePersisted, type PersistedUserMessage } from "./user-message-persisted.js";

const unsubscribes: Array<() => void> = [];

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) {
    unsubscribe();
  }
});

function listen(): PersistedUserMessage[] {
  const seen: PersistedUserMessage[] = [];
  unsubscribes.push(onUserMessagePersisted((message) => seen.push(message)));
  return seen;
}

describe("onUserMessagePersisted", () => {
  it("passes on a user row's client message id and the session the write named", () => {
    const seen = listen();
    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/a.jsonl",
      sessionKey: "agent:main:webchat:a",
      message: { role: "user", content: "hi", clientMessageId: "c-1" },
      messageId: "m-1",
    });
    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/a.jsonl",
      message: { role: "user", content: "hi", __playerOne: { clientMessageId: "c-2" } },
      messageId: "m-2",
    });
    expect(seen).toEqual([{ clientMessageId: "c-1", sessionKey: "agent:main:webchat:a" }, { clientMessageId: "c-2" }]);
  });

  it("ignores other rows: assistant replies, user rows with no client id, and bare file touches", () => {
    const seen = listen();
    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/a.jsonl",
      sessionKey: "agent:main:webchat:a",
      message: { role: "assistant", content: "ok", clientMessageId: "c-1" },
    });
    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/a.jsonl",
      message: { role: "user", content: "typed in a channel" },
    });
    emitSessionTranscriptUpdate("/tmp/a.jsonl");
    expect(seen).toEqual([]);
  });

  it("stops after unsubscribe", () => {
    const seen: PersistedUserMessage[] = [];
    const unsubscribe = onUserMessagePersisted((message) => seen.push(message));
    unsubscribe();
    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/a.jsonl",
      message: { role: "user", content: "hi", clientMessageId: "c-1" },
    });
    expect(seen).toEqual([]);
  });
});
