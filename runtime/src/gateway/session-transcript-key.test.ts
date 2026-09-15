import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";

const {
  loadConfigMock,
  storeFixtureMock,
  resolveGatewaySessionStoreTargetMock,
  resolveSessionTranscriptCandidatesMock,
} = vi.hoisted(() => ({
  loadConfigMock: vi.fn(() => ({ session: {} })),
  storeFixtureMock: vi.fn(),
  resolveGatewaySessionStoreTargetMock: vi.fn(),
  resolveSessionTranscriptCandidatesMock: vi.fn(),
}));

vi.mock("../config/config.js", () => ({
  loadConfig: loadConfigMock,
}));

vi.mock("./session-utils.js", () => ({
  resolveGatewaySessionStoreTarget: resolveGatewaySessionStoreTargetMock,
  resolveSessionTranscriptCandidates: resolveSessionTranscriptCandidatesMock,
}));

/**
 * The resolver builds its candidate map from two INDEXED lookups since #735, so
 * the doubles are those lookups. Mocking `loadCombinedSessionStoreForGateway`
 * here would still compile and still pass -- and test nothing, because nothing
 * calls it any more.
 *
 * `storeFixtureMock` is the suite's store-shaped fixture; the doubles serve it
 * the way the indexes would, by sessionId and by stored sessionFile.
 */
vi.mock("../config/sessions.js", () => ({
  resolveAllAgentSessionStoreTargetsSync: () => [{ agentId: "main", storePath: "/tmp/sessions.json" }],
  findSessionEntriesBySessionId: (_targets: unknown, sessionId: string) =>
    Object.entries((storeFixtureMock() ?? {}) as Record<string, SessionEntry>)
      .filter(([, entry]) => entry?.sessionId === sessionId)
      .map(([sessionKey, entry]) => ({ sessionKey, entry })),
  findSessionEntriesBySessionFile: (_targets: unknown, sessionFile: string) =>
    Object.entries((storeFixtureMock() ?? {}) as Record<string, SessionEntry>)
      .filter(([, entry]) => entry?.sessionFile === sessionFile)
      .map(([sessionKey, entry]) => ({ sessionKey, entry })),
}));

import {
  clearSessionTranscriptKeyCacheForTests,
  resolveSessionKeyForTranscriptFile,
} from "./session-transcript-key.js";

describe("resolveSessionKeyForTranscriptFile", () => {
  const now = 1_700_000_000_000;

  beforeEach(() => {
    clearSessionTranscriptKeyCacheForTests();
    loadConfigMock.mockClear();
    storeFixtureMock.mockReset();
    resolveGatewaySessionStoreTargetMock.mockReset();
    resolveSessionTranscriptCandidatesMock.mockReset();
    resolveGatewaySessionStoreTargetMock.mockImplementation(({ key }: { key: string }) => ({
      agentId: "main",
      storePath: "/tmp/sessions.json",
      canonicalKey: key,
      storeKeys: [key],
    }));
  });

  it("reuses the cached session key for repeat transcript lookups", () => {
    // Transcripts are NAMED from their sessionId here, as production names them
    // (`resolveSessionTranscriptPathInDir`). The old fixture gave them unrelated
    // names, which only worked because the walk compared every row; an indexed
    // lookup asks the store the question the naming contract answers.
    const store = {
      "agent:main:one": { sessionId: "sess-1", updatedAt: now },
      "agent:main:two": { sessionId: "sess-2", updatedAt: now },
    } satisfies Record<string, SessionEntry>;
    storeFixtureMock.mockReturnValue(store);
    resolveSessionTranscriptCandidatesMock.mockImplementation((sessionId: string) => {
      if (sessionId === "sess-1") {
        return ["/tmp/sess-1.jsonl"];
      }
      if (sessionId === "sess-2") {
        return ["/tmp/sess-2.jsonl"];
      }
      return [];
    });

    expect(resolveSessionKeyForTranscriptFile("/tmp/sess-2.jsonl")).toBe("agent:main:two");
    const afterFirst = resolveSessionTranscriptCandidatesMock.mock.calls.length;

    expect(resolveSessionKeyForTranscriptFile("/tmp/sess-2.jsonl")).toBe("agent:main:two");
    // The cached key is confirmed with ONE candidate resolution, not a fresh
    // search. The absolute counts are no longer pinned because the first call no
    // longer walks the store to find its answer -- what matters is that a repeat
    // lookup costs a single confirmation.
    expect(resolveSessionTranscriptCandidatesMock.mock.calls.length).toBe(afterFirst + 1);
  });

  it("drops stale cached mappings and falls back to the current store contents", () => {
    // The fixture obeys the contract `resolveSessionTranscriptCandidates`
    // actually has: a session's transcript path is either NAMED from its
    // sessionId or equals its stored `sessionFile`. Before #735 this suite could
    // hand a session an arbitrary unrelated path, because the walk compared
    // every row; the indexed lookup asks the store the same question the
    // contract answers, so the fixture states the contract instead of a shape
    // production cannot produce. `/tmp/shared.jsonl` is therefore OWNED via a
    // stored `sessionFile`, and ownership moves by moving that.
    let store: Record<string, SessionEntry> = {
      "agent:main:alpha": { sessionId: "sess-alpha", updatedAt: now },
      "agent:main:beta": { sessionId: "sess-beta", updatedAt: now, sessionFile: "/tmp/shared.jsonl" },
    };
    storeFixtureMock.mockImplementation(() => store);
    resolveSessionTranscriptCandidatesMock.mockImplementation(
      (sessionId: string, _storePath?: string, sessionFile?: string) => {
        if (sessionId === "sess-alpha") {
          return ["/tmp/alpha.jsonl"];
        }
        if (sessionId === "sess-beta") {
          return sessionFile ? [sessionFile] : ["/tmp/shared.jsonl"];
        }
        if (sessionId === "sess-alpha-2") {
          return ["/tmp/shared.jsonl"];
        }
        return [];
      },
    );

    expect(resolveSessionKeyForTranscriptFile("/tmp/shared.jsonl")).toBe("agent:main:beta");

    store = {
      "agent:main:alpha": { sessionId: "sess-alpha-2", updatedAt: now + 1, sessionFile: "/tmp/shared.jsonl" },
      "agent:main:beta": {
        sessionId: "sess-beta",
        updatedAt: now + 1,
        sessionFile: "/tmp/beta.jsonl",
      },
    };

    expect(resolveSessionKeyForTranscriptFile("/tmp/shared.jsonl")).toBe("agent:main:alpha");
  });

  it("returns undefined for blank transcript paths", () => {
    expect(resolveSessionKeyForTranscriptFile("   ")).toBeUndefined();
    expect(storeFixtureMock).not.toHaveBeenCalled();
  });
});
