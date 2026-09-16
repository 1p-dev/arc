/**
 * `/compact` on a transcript built with `chat.appendMessage` ended
 * `requested -> running -> cancelled` in ~430 ms and printed
 * "⚙️ Compaction failed: Compaction cancelled" (mai verifier 3.7, 2026-09-16,
 * reproduced twice; the same chat built out of real turns compacted cleanly).
 *
 * Nothing cancelled it. The compactor refused a cut it could not make, pi
 * flattened that into `Error("Compaction cancelled")`, and the runner read the
 * word "cancel" back out of the text.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  clearCompactionRefusalForTests,
  recordCompactionRefusal,
  resolveCompactionTerminalOutcome,
  takeCompactionRefusal,
} from "./compaction-refusal.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "./compaction-safeguard.js";

/** pi's one sentence, from `agent-session.js` -- the refusal and the real cancel share it. */
const PI_CANCELLED = new Error("Compaction cancelled");

const OPERATION_ID = "run-1:diag-1";

beforeEach(() => {
  clearCompactionRefusalForTests();
});

describe("resolveCompactionTerminalOutcome", () => {
  it("calls it cancelled only when something cancelled it", () => {
    expect(resolveCompactionTerminalOutcome({ error: PI_CANCELLED, cancelRequested: true })).toEqual({
      state: "cancelled",
    });
    expect(
      resolveCompactionTerminalOutcome({
        error: PI_CANCELLED,
        cancelRequested: true,
        refusal: { outcome: "skipped", reason: "marker preparation failed (first_kept_entry_missing)" },
      }),
    ).toEqual({ state: "cancelled" });
  });

  it("calls a refusal skipped, and carries the compactor's own reason", () => {
    expect(
      resolveCompactionTerminalOutcome({
        error: PI_CANCELLED,
        cancelRequested: false,
        refusal: { outcome: "skipped", reason: "marker preparation failed (first_kept_entry_missing)" },
      }),
    ).toEqual({ state: "skipped", reason: "marker preparation failed (first_kept_entry_missing)" });
  });

  it("calls a compaction that broke failed, however pi worded it, and says what broke", () => {
    expect(
      resolveCompactionTerminalOutcome({
        error: PI_CANCELLED,
        cancelRequested: false,
        refusal: { outcome: "failed", reason: "checkpoint invalid: missing_identifiers" },
      }),
    ).toEqual({ state: "failed", reason: "checkpoint invalid: missing_identifiers" });
    // The control: an ordinary error with no refusal is still a failure.
    expect(resolveCompactionTerminalOutcome({ error: new Error("provider 500"), cancelRequested: false })).toEqual({
      state: "failed",
    });
  });

  it("calls pi's own refusals skipped when no reason reached the slot", () => {
    expect(resolveCompactionTerminalOutcome({ error: PI_CANCELLED, cancelRequested: false })).toEqual({
      state: "skipped",
      reason: "compaction declined; history preserved",
    });
    expect(
      resolveCompactionTerminalOutcome({
        error: new Error("Nothing to compact (session too small)"),
        cancelRequested: false,
      }),
    ).toEqual({ state: "skipped", reason: "nothing to compact" });
  });
});

describe("the refusal slot", () => {
  it("hands a refusal to the operation it belongs to, once", () => {
    recordCompactionRefusal({ operationId: OPERATION_ID, outcome: "skipped", reason: "no API key" });

    expect(takeCompactionRefusal(OPERATION_ID)).toEqual({
      operationId: OPERATION_ID,
      outcome: "skipped",
      reason: "no API key",
    });
    expect(takeCompactionRefusal(OPERATION_ID)).toBeUndefined();
  });

  it("leaves another operation's refusal alone", () => {
    recordCompactionRefusal({ operationId: "some-other-run:diag", outcome: "skipped", reason: "no API key" });

    expect(takeCompactionRefusal(OPERATION_ID)).toBeUndefined();
    // The control: it is still there for its own operation.
    expect(takeCompactionRefusal("some-other-run:diag")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// The safeguard, driven over a fixture transcript of APPENDED entries.
// ---------------------------------------------------------------------------

type CompactionHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

function registerHandler(): CompactionHandler {
  let handler: CompactionHandler | undefined;
  const api = {
    on: vi.fn((event: string, registered: CompactionHandler) => {
      if (event === "session_before_compact") {
        handler = registered;
      }
    }),
  } as unknown as ExtensionAPI;
  compactionSafeguardExtension(api);
  if (!handler) {
    throw new Error("session_before_compact was never registered");
  }
  return handler;
}

function stubSessionManager(): ExtensionContext["sessionManager"] {
  return {
    getCwd: () => "/stub",
    getSessionDir: () => "/stub",
    getSessionId: () => "stub-id",
    getSessionFile: () => undefined,
    getLeafId: () => null,
    getLeafEntry: () => undefined,
    getEntry: () => undefined,
    getLabel: () => undefined,
    getBranch: () => [],
    buildContextEntries: () => [],
    getHeader: () => null,
    getEntries: () => [],
    getTree: () => [],
    getSessionName: () => undefined,
  } as ExtensionContext["sessionManager"];
}

function modelFixture(): Model<Api> {
  return {
    id: "claude-opus-4-5",
    name: "Claude Opus 4.5",
    provider: "anthropic",
    api: "anthropic" as const,
    baseUrl: "https://api.anthropic.com",
    contextWindow: 200000,
    maxTokens: 4096,
    reasoning: false,
    input: ["text"] as const,
    cost: { input: 15, output: 75, cacheRead: 0, cacheWrite: 0 },
  };
}

/**
 * A transcript the way `chat.appendMessage` leaves one: rows that are real
 * conversation, and a preparation whose retained cut names an entry the branch
 * does not carry. That is what the compactor cannot map.
 */
function appendedTranscriptEvent() {
  const messages: AgentMessage[] = [
    castAgentMessage({ role: "user", content: "Write a short paragraph about lighthouses.", timestamp: 1 }),
    castAgentMessage({ role: "assistant", content: "A lighthouse marks a hazard for shipping.", timestamp: 2 }),
  ];
  const branchEntries = messages.map((message, index) => ({
    type: "message" as const,
    id: `appended-${index}`,
    parentId: index > 0 ? `appended-${index - 1}` : null,
    timestamp: new Date(index + 1).toISOString(),
    message,
  }));
  return {
    preparation: {
      messagesToSummarize: messages,
      turnPrefixMessages: [] as AgentMessage[],
      // Never appears in `branchEntries`: the appended rows were written
      // straight to the transcript and the cut points past them.
      firstKeptEntryId: "appended-missing",
      tokensBefore: 4000,
      fileOps: { read: [], edited: [], written: [] },
    },
    branchEntries,
    customInstructions: "",
    signal: new AbortController().signal,
  };
}

describe("the safeguard on a transcript of appended entries", () => {
  it("states that it SKIPPED, with the reason, instead of letting pi call it a cancel", async () => {
    const handler = registerHandler();
    const sessionManager = stubSessionManager();
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: OPERATION_ID,
      model: modelFixture(),
    });
    const ctx = {
      model: undefined,
      sessionManager,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {} }),
      },
    } as unknown as ExtensionContext;

    const result = (await handler(appendedTranscriptEvent(), ctx)) as { cancel?: boolean };

    // pi's contract is unchanged: the compaction does not happen and history is
    // left intact.
    expect(result.cancel).toBe(true);

    const refusal = takeCompactionRefusal(OPERATION_ID);
    expect(refusal).toEqual({
      operationId: OPERATION_ID,
      outcome: "skipped",
      reason: "marker preparation failed (first_kept_entry_missing)",
    });

    // And that is what the runner writes on the episode: `skipped` with the
    // reason, never `cancelled`, so `commands-compact.ts` prints no failure
    // line for a compaction nobody cancelled.
    expect(resolveCompactionTerminalOutcome({ error: PI_CANCELLED, cancelRequested: false, refusal })).toEqual({
      state: "skipped",
      reason: "marker preparation failed (first_kept_entry_missing)",
    });
  });

  it("states that it skipped when there is no API key for the compactor", async () => {
    const handler = registerHandler();
    const sessionManager = stubSessionManager();
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: OPERATION_ID,
      model: modelFixture(),
    });
    const ctx = {
      model: undefined,
      sessionManager,
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false }) },
    } as unknown as ExtensionContext;

    const result = (await handler(appendedTranscriptEvent(), ctx)) as { cancel?: boolean };

    expect(result.cancel).toBe(true);
    expect(takeCompactionRefusal(OPERATION_ID)).toEqual({
      operationId: OPERATION_ID,
      outcome: "skipped",
      reason: "no API key for the compaction model",
    });
  });
});
