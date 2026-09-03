import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearAutoContinuationPending as clearMarker,
  markAutoContinuationPending,
} from "../agents/announce-suppression/auto-bump.js";
import {
  classifyToolsLoadContinuation,
  clearAutoContinuationPending,
  peekAutoContinuationPending,
} from "./auto-continuation.js";

/**
 * The auto-continuation reader.
 *
 * It used to reach a marker the plugin owned through two `globalThis`
 * functions, and normalised whatever came back because the value crossed an
 * untyped boundary. Chunk 19 moved the marker into the runtime
 * (`agents/announce-suppression/auto-bump.ts`), so these cases drive the real
 * marker and the shapes that only an untyped bridge could produce are gone
 * with the bridge.
 */

const SESSION = "agent:main:aa:session";
const OTHER = "agent:main:aa:other";

beforeEach(() => {
  vi.useRealTimers();
  clearMarker(SESSION, "continuation-1");
  clearMarker(OTHER, "continuation-1");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("auto-continuation reader", () => {
  test("answers the pending continuation for the session that holds one", () => {
    const pending = markAutoContinuationPending(SESSION, "tools_load", "continuation-1");

    expect(peekAutoContinuationPending(SESSION)).toEqual(pending);
    expect(peekAutoContinuationPending(OTHER)).toBeNull();
  });

  test("drops a continuation whose window has passed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markAutoContinuationPending(SESSION, "tools_load", "continuation-1");
    expect(peekAutoContinuationPending(SESSION)).not.toBeNull();

    vi.setSystemTime(new Date("2026-08-30T00:02:01.000Z"));
    expect(peekAutoContinuationPending(SESSION)).toBeNull();
  });

  test("clears the marker it is asked about, and only that one", () => {
    markAutoContinuationPending(SESSION, "tools_load", "continuation-1");

    // A late clear from a superseded continuation must not drop the live one.
    clearAutoContinuationPending(SESSION, "continuation-0");
    expect(peekAutoContinuationPending(SESSION)?.continuationId).toBe("continuation-1");

    clearAutoContinuationPending(SESSION, "continuation-1");
    expect(peekAutoContinuationPending(SESSION)).toBeNull();
  });

  test("classifies only a different known continuation as superseded", () => {
    markAutoContinuationPending(SESSION, "tools_load", "current-continuation");

    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "current-continuation",
      }),
    ).toBe("current");
    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "older-continuation",
      }),
    ).toBe("superseded");

    clearMarker(SESSION, "current-continuation");
  });

  test("fails open when there is no correlation state to compare against", () => {
    // A runtime restart drops every marker: the continuation must run, not be
    // treated as superseded.
    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "internal_system",
        sourceTool: "tools_load",
        continuationId: "continuation-after-restart",
      }),
    ).toBe("unknown");
  });

  test("fails open when the message carries no continuation id", () => {
    markAutoContinuationPending(SESSION, "tools_load", "current-continuation");
    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "internal_system",
        sourceTool: "tools_load",
      }),
    ).toBe("unknown");
    clearMarker(SESSION, "current-continuation");
  });

  test("does not classify unrelated internal messages", () => {
    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "internal_system",
        sourceTool: "another_tool",
        continuationId: "continuation-1",
      }),
    ).toBe("not_tools_load");
  });

  test("does not classify an external user message", () => {
    expect(
      classifyToolsLoadContinuation(SESSION, {
        kind: "external_user",
        continuationId: "continuation-1",
      }),
    ).toBe("not_tools_load");
  });
});
