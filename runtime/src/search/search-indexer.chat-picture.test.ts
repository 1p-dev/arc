import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSearchIndexerSink } from "./search-indexer.js";

beforeEach(() => {
  vi.stubEnv("SEARCH_INDEXER_URL", "http://127.0.0.1:9");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("does not read a chat again for its new picture, as it does for a message", async () => {
  const sink = createSearchIndexerSink();
  const tell = async (action: string) =>
    await sink?.handle({
      type: "session_index.updated",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId: "agent:main:aa:chat",
      createdAt: "2026-11-01T12:00:00.000Z",
      payload: { action },
    });
  const before = vi.getTimerCount();
  await tell("picture");
  expect(vi.getTimerCount()).toBe(before);
  await tell("message");
  expect(vi.getTimerCount()).toBe(before + 1);
});
