import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles.js";
import { parseProvisionalCompactionEntryMarkers } from "../compaction-prompt.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";

/**
 * T-1206, path 3: a compaction's summary runs through the real account rotation, which uses the caller's fallback
 * binding when the store has no account for the provider or cannot be read. That binding used to carry the turn's
 * key and no account, so on a router account (`<provider>:via:<adapter>:<prefix>`) the summary went untagged to the
 * provider's own host with the router's client key. The fallback now carries the router account, so the call is
 * tagged and goes through the router (or is refused); a direct account's fallback is unchanged.
 */

const state = vi.hoisted(() => ({
  storeUnreadable: false,
}));

vi.mock("../auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-profiles.js")>();
  const emptyStore = (): AuthProfileStore => ({ version: 1, profiles: {} }) as AuthProfileStore;
  return {
    ...actual,
    // No account for any provider; the rotation's own store read can also fail outright.
    loadAuthProfileStoreForRuntime: () => {
      if (state.storeUnreadable) {
        throw new Error("auth store unreadable (test)");
      }
      return emptyStore();
    },
    ensureAuthProfileStore: () => emptyStore(),
  };
});

const { default: compactionSafeguardExtension, __testing } = await import("./compaction-safeguard.js");

// The turn's key as the model registry hands it to the compaction: on a router account, the router's client key.
const TURN_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: test fixture, not a credential

type CompactionHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

const CHECKPOINT = [
  "## Goal",
  "Continue the active task.",
  "## Progress",
  "Implementation is in progress.",
  "## Decisions",
  "Keep the current flow.",
  "## Constraints/Rules",
  "Preserve safety checks.",
  "## Pending user asks",
  "Provide a status update.",
  "## Next steps",
  "Verify the result.",
  "## Critical context",
  "The checkpoint must remain actionable.",
  "## Exact identifiers",
  "None captured.",
].join("\n");

type SeenCall = { hasAuthProfileId: boolean; authProfileId?: string; apiKey: string };
const seenCalls: SeenCall[] = [];
const persistMove = vi.fn(async (_params: { from: string; to: string; cause: string; sessionKey?: string }) => {});

beforeEach(() => {
  seenCalls.length = 0;
  state.storeUnreadable = false;
  persistMove.mockClear();
  __testing.setPersistSessionAccountMoveForTest(persistMove);
  __testing.setSummarizeInStagesV2ForTest(async (params) => {
    seenCalls.push({
      hasAuthProfileId: "authProfileId" in params,
      authProfileId: params.authProfileId,
      apiKey: params.apiKey,
    });
    const text = params.messages
      .flatMap((message) => {
        const content = (message as { content?: unknown }).content;
        if (typeof content === "string") {
          return [content];
        }
        if (!Array.isArray(content)) {
          return [];
        }
        return content.flatMap((part) => {
          const value = part && typeof part === "object" ? (part as { text?: unknown }).text : null;
          return typeof value === "string" ? [value] : [];
        });
      })
      .join("\n");
    const markers = parseProvisionalCompactionEntryMarkers(text, { expectedNonce: params.expectedNonce });
    const first = markers[0];
    const last = markers.at(-1);
    if (!first || !last) {
      return { checkpoint: CHECKPOINT, reportFragments: [], reportStatus: "reportless" };
    }
    return {
      checkpoint: CHECKPOINT,
      reportFragments: [
        {
          report: `- Test report ` + JSON.stringify({ fromEntryId: first.entryId, toEntryId: last.entryId }),
          coveredRange: {
            firstEntryId: first.entryId,
            lastEntryId: last.entryId,
            fromTs: Date.parse(first.timestamp),
            toTs: Date.parse(last.timestamp),
          },
          entryIds: markers.map((marker) => marker.entryId),
        },
      ],
      reportStatus: "valid",
    };
  });
});

afterEach(() => {
  __testing.setSummarizeInStagesV2ForTest();
  __testing.setPersistSessionAccountMoveForTest();
});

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
  };
}

function compactionHandler(): CompactionHandler {
  let handler: CompactionHandler | undefined;
  compactionSafeguardExtension({
    on: vi.fn((event: string, registered: CompactionHandler) => {
      if (event === "session_before_compact") {
        handler = registered;
      }
    }),
  } as unknown as ExtensionAPI);
  if (!handler) {
    throw new Error("the safeguard registered no compaction handler");
  }
  const registered = handler;
  return async (event, ctx) => {
    // The branch must hold the preparation's own message objects: the marker step matches entries to them by identity.
    const preparation = (event as { preparation: { messagesToSummarize: AgentMessage[]; firstKeptEntryId: string } })
      .preparation;
    const branchEntries = preparation.messagesToSummarize.map((message, index) => ({
      type: "message" as const,
      id: `source-entry-${index}`,
      parentId: index > 0 ? `source-entry-${index - 1}` : null,
      timestamp: new Date(index + 1).toISOString(),
      message,
    }));
    branchEntries.push({
      type: "message",
      id: preparation.firstKeptEntryId,
      parentId: branchEntries.at(-1)?.id ?? null,
      timestamp: new Date(branchEntries.length + 1).toISOString(),
      message: { role: "user", content: "retained", timestamp: branchEntries.length + 1 } as AgentMessage,
    });
    return await registered({ ...(event as object), branchEntries }, ctx);
  };
}

function compactionEvent() {
  return {
    preparation: {
      messagesToSummarize: [{ role: "user", content: "summarize me", timestamp: 1 }] as AgentMessage[],
      turnPrefixMessages: [] as AgentMessage[],
      firstKeptEntryId: "entry-1",
      tokensBefore: 1000,
      fileOps: { read: [], edited: [], written: [] },
      settings: { reserveTokens: 4000 },
      previousSummary: undefined,
      isSplitTurn: false,
    },
    customInstructions: "",
    signal: new AbortController().signal,
  };
}

function anthropicModel(): Model<Api> {
  return {
    id: "claude-test",
    name: "claude-test",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://fixture.invalid",
    contextWindow: 128_000,
    maxTokens: 8_000,
    reasoning: false,
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  };
}

async function compact(authProfileId: string) {
  const sessionManager = stubSessionManager();
  setCompactionSafeguardRuntime(sessionManager, {
    model: anthropicModel(),
    agentDir: "/tmp/agent-router-fallback-fixture",
    authProfileId,
    activeOperationId: "test-operation",
    sessionKey: "agent:main:chat:router-fallback",
  });
  const ctx = {
    model: undefined,
    sessionManager,
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: TURN_KEY, headers: {} }),
    },
  };
  return (await compactionHandler()(compactionEvent(), ctx)) as { cancel?: boolean };
}

describe("compaction fallback binding on a router account (T-1206)", () => {
  it("tags the summary call with the router account when the store has no account for the provider", async () => {
    const result = await compact("anthropic:via:cliproxy:a5");
    expect(result.cancel).not.toBe(true);
    expect(seenCalls).toEqual([
      { hasAuthProfileId: true, authProfileId: "anthropic:via:cliproxy:a5", apiKey: TURN_KEY },
    ]);
    // Served on the turn's own account: no move is written.
    expect(persistMove).not.toHaveBeenCalled();
  });

  it("tags the summary call with the router account when the store cannot be read", async () => {
    state.storeUnreadable = true;
    const result = await compact("anthropic:via:cliproxy:a5");
    expect(result.cancel).not.toBe(true);
    expect(seenCalls).toEqual([
      { hasAuthProfileId: true, authProfileId: "anthropic:via:cliproxy:a5", apiKey: TURN_KEY },
    ]);
  });

  it("leaves a direct account's fallback as it was: no account on the summary call", async () => {
    const result = await compact("anthropic:default");
    expect(result.cancel).not.toBe(true);
    expect(seenCalls).toEqual([{ hasAuthProfileId: false, authProfileId: undefined, apiKey: TURN_KEY }]);
    expect(persistMove).not.toHaveBeenCalled();
  });
});
