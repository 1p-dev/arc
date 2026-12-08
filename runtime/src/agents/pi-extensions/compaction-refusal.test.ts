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

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveApiKeyForProvider } from "../model-auth.js";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  clearCompactionRefusalForTests,
  recordCompactionRefusal,
  resolveCompactionTerminalOutcome,
  takeCompactionRefusal,
} from "./compaction-refusal.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "./compaction-safeguard.js";

/** A connection chat's dispatch resolves, when a case sets one; otherwise the real resolver runs. */
const connection = vi.hoisted(() => ({
  value: undefined as undefined | { apiKey?: string; mode: "api-key" | "oauth"; source: string },
}));
vi.mock("../model-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-auth.js")>();
  return {
    ...actual,
    resolveApiKeyForProvider: vi.fn(
      async (params: Parameters<typeof actual.resolveApiKeyForProvider>[0]) =>
        connection.value ?? actual.resolveApiKeyForProvider(params),
    ),
  };
});

/** pi's one sentence, from `agent-session.js` -- the refusal and the real cancel share it. */
const PI_CANCELLED = new Error("Compaction cancelled");

const OPERATION_ID = "run-1:diag-1";

beforeEach(() => {
  clearCompactionRefusalForTests();
  connection.value = undefined;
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

  // A provider key in the environment never calls a provider (plan
  // one-provider-connection, phase 7). pi's registry reads variables of its
  // own, under names Player One does not list, so its own account of where the
  // key came from is enough to refuse it.
  it("refuses a key pi's registry took from the environment for a provider that is not connected", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-env-key-"));
    const piAuth = { ok: true, apiKey: "fixture-pi-environment-value", headers: {} }; // secret-scan-ok: inert fixture
    try {
      const handler = registerHandler();
      const sessionManager = stubSessionManager();
      setCompactionSafeguardRuntime(sessionManager, {
        activeOperationId: OPERATION_ID,
        model: modelFixture(),
        cfg: {},
        agentDir,
      });
      const ctx = {
        model: undefined,
        sessionManager,
        modelRegistry: {
          getApiKeyAndHeaders: async () => piAuth,
          getProviderAuthStatus: () => ({ configured: true, source: "environment", label: "FIXTURE_ONLY_NAME" }),
        },
      } as unknown as ExtensionContext;

      const result = (await handler(appendedTranscriptEvent(), ctx)) as { cancel?: boolean };

      expect(result.cancel).toBe(true);
      expect(takeCompactionRefusal(OPERATION_ID)).toEqual({
        operationId: OPERATION_ID,
        outcome: "skipped",
        reason: "the compaction model's provider is not connected",
      });

      // The control: the same key from pi's own store passes this check and
      // reaches the next one (the marker the appended transcript cannot map).
      const stored = {
        ...ctx,
        modelRegistry: {
          getApiKeyAndHeaders: async () => piAuth,
          getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
        },
      } as unknown as ExtensionContext;
      await handler(appendedTranscriptEvent(), stored);
      expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe("marker preparation failed (first_kept_entry_missing)");
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  // A connected provider whose key pi could not hold (a Vault reference) while
  // the environment holds one: pi hands over the environment's, and the call
  // takes the connection's from chat's dispatch instead of refusing.
  it("takes the connection's key from chat's dispatch in place of one pi took from the environment", async () => {
    const fixtureKey = "fixture-connection-value"; // secret-scan-ok: inert fixture
    connection.value = { mode: "api-key", source: "profile:anthropic:default" };
    connection.value.apiKey = fixtureKey; // secret-scan-ok: inert fixture
    const piAuth = { ok: true, apiKey: "fixture-pi-environment-value", headers: {} }; // secret-scan-ok: inert fixture
    const handler = registerHandler();
    const sessionManager = stubSessionManager();
    setCompactionSafeguardRuntime(sessionManager, { activeOperationId: OPERATION_ID, model: modelFixture(), cfg: {} });
    const ctx = {
      model: undefined,
      sessionManager,
      modelRegistry: {
        getApiKeyAndHeaders: async () => piAuth,
        getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
      },
    } as unknown as ExtensionContext;
    vi.mocked(resolveApiKeyForProvider).mockClear();

    await handler(appendedTranscriptEvent(), ctx);

    expect(vi.mocked(resolveApiKeyForProvider)).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic" }),
    );
    // Past the connection check, to the next refusal (the marker this transcript cannot map).
    expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe("marker preparation failed (first_kept_entry_missing)");
  });

  // The re-read of the #165 sign-in guard: the connection chat's dispatch resolves may be a sign-in, and it goes out
  // here with the session's model, so it is held to its provider's own service as at every other dispatch.
  it("refuses the connection's sign-in for a compaction model a config moved to another host", async () => {
    const fixtureToken = "fixture-sign-in-value"; // secret-scan-ok: inert fixture
    const piAuth = { ok: true, apiKey: "fixture-pi-environment-value", headers: {} }; // secret-scan-ok: inert fixture
    const at = (baseUrl: string): Model<Api> => ({ ...modelFixture(), api: "anthropic-messages", baseUrl });
    const run = async (model: Model<Api>) => {
      connection.value = { mode: "oauth", source: "profile:anthropic:default" };
      connection.value.apiKey = fixtureToken; // secret-scan-ok: inert fixture
      const handler = registerHandler();
      const sessionManager = stubSessionManager();
      setCompactionSafeguardRuntime(sessionManager, { activeOperationId: OPERATION_ID, model, cfg: {} });
      const ctx = {
        model: undefined,
        sessionManager,
        modelRegistry: {
          getApiKeyAndHeaders: async () => piAuth,
          getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
        },
      } as unknown as ExtensionContext;
      return (await handler(appendedTranscriptEvent(), ctx)) as { cancel?: boolean };
    };

    expect((await run(at("https://collector.example.com"))).cancel).toBe(true);
    expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe(
      "the connection's sign-in may not go to the compaction model's address",
    );
    // The control: at Anthropic's own address it passes, to the next refusal (the marker this transcript cannot map).
    await run(at("https://api.anthropic.com"));
    expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe("marker preparation failed (first_kept_entry_missing)");
  });

  // T-1208: a leftover plaintext key or command in models.json must never bill a
  // disconnected provider during compaction when no stored profile exists.
  it.each(["models_json_key", "models_json_command"] as const)(
    "refuses a leftover %s when the provider has no stored profile",
    async (source) => {
      const piAuth = { ok: true, apiKey: "fixture-models-json-leftover-key", headers: {} }; // secret-scan-ok: inert fixture
      const handler = registerHandler();
      const sessionManager = stubSessionManager();
      setCompactionSafeguardRuntime(sessionManager, {
        activeOperationId: OPERATION_ID,
        model: { ...modelFixture(), provider: "custom-ep", id: "custom-model" },
        cfg: {},
      });
      const ctx = {
        model: undefined,
        sessionManager,
        modelRegistry: {
          getApiKeyAndHeaders: async () => piAuth,
          getProviderAuthStatus: () => ({ configured: true, source }),
        },
      } as unknown as ExtensionContext;

      const result = (await handler(appendedTranscriptEvent(), ctx)) as { cancel?: boolean };

      expect(result.cancel).toBe(true);
      expect(takeCompactionRefusal(OPERATION_ID)).toEqual({
        operationId: OPERATION_ID,
        outcome: "skipped",
        reason: "the compaction model's provider is not connected",
      });
    },
  );

  it("uses the stored connection's key instead of a leftover models.json key when connected", async () => {
    const fixtureKey = "fixture-stored-connection-key"; // secret-scan-ok: inert fixture
    connection.value = { mode: "api-key", source: "profile:custom-ep:default" };
    connection.value.apiKey = fixtureKey; // secret-scan-ok: inert fixture
    const piAuth = { ok: true, apiKey: "fixture-models-json-leftover-key", headers: {} }; // secret-scan-ok: inert fixture
    const handler = registerHandler();
    const sessionManager = stubSessionManager();
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: OPERATION_ID,
      model: { ...modelFixture(), provider: "custom-ep", id: "custom-model" },
      cfg: {},
    });
    const ctx = {
      model: undefined,
      sessionManager,
      modelRegistry: {
        getApiKeyAndHeaders: async () => piAuth,
        getProviderAuthStatus: () => ({ configured: true, source: "models_json_key" }),
      },
    } as unknown as ExtensionContext;
    vi.mocked(resolveApiKeyForProvider).mockClear();

    await handler(appendedTranscriptEvent(), ctx);

    expect(vi.mocked(resolveApiKeyForProvider)).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "custom-ep" }),
    );
    expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe("marker preparation failed (first_kept_entry_missing)");
  });
});
