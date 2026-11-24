import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileBinding, AuthProfileRotationParams } from "../auth-profile-rotation.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import { parseProvisionalCompactionEntryMarkers } from "../compaction-prompt.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";

/**
 * Account placement, part 6: a compaction stays on the turn's own account. A
 * turn-end compaction is held to it, so a failure there skips and the next
 * turn compacts; only an overflow may move, through the placer, and the
 * account it moved to is written on the row as the session's move.
 *
 * The rotation is scripted: held to its account it tries only that one;
 * otherwise it asks the move's chooser and tries what it picks.
 */

const state = vi.hoisted(() => ({
  accounts: [] as string[],
  failing: new Set<string>(),
  servedOn: undefined as string | undefined,
  rotation: undefined as
    | { stayOnPreferred?: boolean; preferredProfileId?: string; hasChooseMove: boolean }
    | undefined,
}));

vi.mock("../auth-profile-rotation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profile-rotation.js")>()),
  runWithAuthProfileRotation: async <T>(params: AuthProfileRotationParams<T>) => {
    state.rotation = {
      stayOnPreferred: params.stayOnPreferred,
      preferredProfileId: params.preferredProfileId,
      hasChooseMove: params.chooseMove !== undefined,
    };
    const [own, ...others] = state.accounts;
    const tries = params.stayOnPreferred
      ? [own]
      : [own, params.chooseMove?.(others, { version: 1, profiles: {} } as AuthProfileStore) ?? others[0]];
    let lastError: unknown;
    for (const [index, profileId] of tries.entries()) {
      state.servedOn = profileId;
      try {
        const binding: AuthProfileBinding = { profileId, apiKey: `fixture-key-${index}`, rotated: index > 0 }; // secret-scan-ok: test fixture
        return await params.attempt(binding);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  },
}));

vi.mock("../auth-profiles/place-moving-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/place-moving-session.js")>()),
  // The placer's pick, visible against the order's next.
  placeMovingSession: (params: { among: readonly string[] }) => params.among.at(-1),
}));

const { default: compactionSafeguardExtension, __testing } = await import("./compaction-safeguard.js");

const persistMove = vi.fn(async (_params: { from: string; to: string; cause: string; sessionKey?: string }) => {});

const LISTED = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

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

const seenCosts: unknown[] = [];
const seenSessionKeys: Array<string | undefined> = [];

beforeEach(() => {
  seenCosts.length = 0;
  seenSessionKeys.length = 0;
  __testing.setSummarizeInStagesV2ForTest(async (params) => {
    seenCosts.push((params.model as Model<Api>).cost);
    seenSessionKeys.push(params.sessionKey);
    if (state.failing.has(state.servedOn ?? "")) {
      throw new Error("429 rate limit exceeded");
    }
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
    // The branch must hold the preparation's own message objects: the marker
    // step matches entries to them by identity.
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

function modelFor(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 128_000,
    maxTokens: 8_000,
    reasoning: false,
    input: ["text"],
    cost: { ...LISTED },
  };
}


async function compact(params: { mayMove?: boolean; accounts: string[]; failing?: string[] }) {
  const sessionManager = stubSessionManager();
  setCompactionSafeguardRuntime(sessionManager, {
    model: modelFor("anthropic", "claude-test"),
    agentDir: "/tmp/agent",
    authProfileId: params.accounts[0],
    activeOperationId: "test-operation",
    sessionKey: "agent:main:chat:moves",
    ...(params.mayMove ? { compactionMayMove: true } : {}),
  });
  state.accounts = params.accounts;
  state.failing = new Set(params.failing ?? []);
  const ctx = {
    model: undefined,
    sessionManager,
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {} }), // secret-scan-ok: test fixture
    },
  };
  return (await compactionHandler()(compactionEvent(), ctx)) as { cancel?: boolean };
}

beforeEach(() => {
  persistMove.mockClear();
  state.rotation = undefined;
  __testing.setPersistSessionAccountMoveForTest(persistMove);
});

afterEach(() => {
  __testing.setPersistSessionAccountMoveForTest();
});

describe("turn-end compaction stays on the turn's own account", () => {
  const ACCOUNTS = ["anthropic:d2", "anthropic:d4", "anthropic:d1"];

  it("is held to the turn's account and offered no move", async () => {
    const result = await compact({ accounts: ACCOUNTS });
    expect(result.cancel).not.toBe(true);
    expect(state.rotation).toEqual({ stayOnPreferred: true, preferredProfileId: "anthropic:d2", hasChooseMove: false });
    expect(seenCosts).toHaveLength(1);
    expect(persistMove).not.toHaveBeenCalled();
  });

  it("skips on a failure there, never rotating by itself, and writes no move", async () => {
    const result = await compact({ accounts: ACCOUNTS, failing: ["anthropic:d2"] });
    expect(result.cancel).toBe(true);
    expect(seenCosts).toHaveLength(1);
    expect(persistMove).not.toHaveBeenCalled();
  });
});

describe("an overflow compaction, the one that may move", () => {
  const ACCOUNTS = ["anthropic:d2", "anthropic:d4", "anthropic:d1"];

  it("moves through the placer when its own account fails, and writes the move on the row", async () => {
    const result = await compact({ mayMove: true, accounts: ACCOUNTS, failing: ["anthropic:d2"] });
    expect(result.cancel).not.toBe(true);
    expect(state.rotation).toMatchObject({ stayOnPreferred: false, hasChooseMove: true });
    // The placer's pick (the last account here), not the order's next.
    expect(state.servedOn).toBe("anthropic:d1");
    expect(persistMove).toHaveBeenCalledTimes(1);
    expect(persistMove.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:chat:moves",
      from: "anthropic:d2",
      to: "anthropic:d1",
      cause: "overflow",
    });
  });

  it("writes no move when it served on the turn's own account", async () => {
    const result = await compact({ mayMove: true, accounts: ACCOUNTS });
    expect(result.cancel).not.toBe(true);
    expect(persistMove).not.toHaveBeenCalled();
  });
});
