import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeAccountForAllowedModel } from "../auth-profiles/account-place.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import { parseProvisionalCompactionEntryMarkers } from "../compaction-prompt.js";
import { takeCompactionRefusal } from "./compaction-refusal.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";
import compactionSafeguardExtension, { __testing } from "./compaction-safeguard.js";

const HOUR = 3_600_000;
const OPERATION_ID = "op-safeguard-model-id";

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

type CompactionHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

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

function registerHandler(): CompactionHandler {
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
      type: "message" as const,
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

function routerModel(id: string): Model<Api> {
  return {
    id,
    name: id,
    provider: "my-router",
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
    contextWindow: 128_000,
    maxTokens: 8_000,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

let dir = "";
const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
const seenKeys: string[] = [];

beforeEach(() => {
  seenKeys.length = 0;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-safeguard-model-id-"));
  __testing.setSummarizeInStagesV2ForTest(async (params) => {
    seenKeys.push(params.apiKey);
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
  takeCompactionRefusal(OPERATION_ID);
  clearRuntimeAuthProfileStoreSnapshots();
  fs.rmSync(dir, { recursive: true, force: true });
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
});

describe("compaction safeguard connection lookup with modelId", () => {
  it("runs compaction on a free-only allowed model when pi's key came from the environment", async () => {
    const now = Date.now();
    saveAuthProfileStore(
      {
        version: 1,
        accountYesSince: now - HOUR,
        profiles: {
          "my-router:a": { type: "api_key", provider: "my-router", key: "fixture-a-key" }, // secret-scan-ok
        },
        accountPlace: { "my-router:a": "not_routable" },
        ownerBilling: {
          "my-router:a": {
            models: {
              "free-x": { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" },
            },
          },
        },
      },
      dir,
    );
    clearRuntimeAuthProfileStoreSnapshots();

    expect(
      await placeAccountForAllowedModel({
        provider: "my-router",
        kind: "chat",
        modelId: "free-x",
        rowPhrase: "free",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("my-router:a");

    const afterAllow = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    saveAuthProfileStore(
      {
        ...afterAllow,
        profiles: {
          ...afterAllow.profiles,
          "my-router:b": { type: "api_key", provider: "my-router", key: "fixture-b-key" }, // secret-scan-ok
        },
        order: { "my-router": ["my-router:a", "my-router:b"] },
        accountPlace: { ...afterAllow.accountPlace, "my-router:b": "routable" },
        accountYes: {
          ...afterAllow.accountYes,
          "my-router:b": { chat: { by: "operator", at: now, via: "page", phrase: "pay_per_use" } },
        },
      },
      dir,
    );
    clearRuntimeAuthProfileStoreSnapshots();

    const handler = registerHandler();
    const sessionManager = stubSessionManager();
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: OPERATION_ID,
      model: routerModel("free-x"),
      cfg: {},
      agentDir: dir,
      allowedProfileIds: ["my-router:a"],
    });
    const ctx = {
      model: undefined,
      sessionManager,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture-env-key", headers: {} }), // secret-scan-ok
        getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
      },
    } as unknown as ExtensionContext;

    const result = (await handler(compactionEvent(), ctx)) as { cancel?: boolean; compaction?: unknown };

    expect(result.cancel).not.toBe(true);
    expect(result.compaction).toBeDefined();
    expect(seenKeys).toEqual(["fixture-a-key"]);
    expect(takeCompactionRefusal(OPERATION_ID)).toBeUndefined();

    // Control: a billable model on the same allowed account is skipped as not connected.
    const billableManager = stubSessionManager();
    setCompactionSafeguardRuntime(billableManager, {
      activeOperationId: OPERATION_ID,
      model: routerModel("paid-y"),
      cfg: {},
      agentDir: dir,
      allowedProfileIds: ["my-router:a"],
    });
    const billableResult = (await handler(compactionEvent(), {
      ...ctx,
      sessionManager: billableManager,
    })) as { cancel?: boolean };
    expect(billableResult.cancel).toBe(true);
    expect(takeCompactionRefusal(OPERATION_ID)?.reason).toBe("the compaction model's provider is not connected");
  });
});
