import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import type { AuthProfileBinding } from "../auth-profile-rotation.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import { parseProvisionalCompactionEntryMarkers } from "../compaction-prompt.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";

/**
 * The compaction safeguard rotates accounts on its own
 * (`runWithAuthProfileRotation`), so each account it compacts under is priced
 * as that account, from the listed price the runner handed it -- never from the
 * run's own model, which is already priced for the run's account.
 *
 * The rotation is scripted here: it walks the listed accounts, the first
 * attempt fails, and the next one answers. The summary call records the cost
 * of the model it was handed.
 */

const state = vi.hoisted(() => ({
  store: undefined as AuthProfileStore | undefined,
  accounts: [] as string[],
}));

vi.mock("../auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles.js")>()),
  ensureAuthProfileStore: () => state.store,
}));

vi.mock("../auth-profile-rotation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profile-rotation.js")>()),
  runWithAuthProfileRotation: async <T>(params: { attempt: (binding: AuthProfileBinding) => Promise<T> }) => {
    let lastError: unknown;
    for (const [index, profileId] of state.accounts.entries()) {
      try {
        return await params.attempt({ profileId, apiKey: `fixture-key-${index}`, rotated: index > 0 }); // secret-scan-ok: test fixture
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  },
}));

const { default: compactionSafeguardExtension, __testing } = await import("./compaction-safeguard.js");

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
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
const seenRouterAccounts: unknown[] = [];

beforeEach(() => {
  seenCosts.length = 0;
  seenSessionKeys.length = 0;
  seenRouterAccounts.length = 0;
  __testing.setSummarizeInStagesV2ForTest(async (params) => {
    seenCosts.push((params.model as Model<Api>).cost);
    seenSessionKeys.push(params.sessionKey);
    seenRouterAccounts.push(params.routerAccount);
    if (seenCosts.length === 1 && state.accounts.length > 1) {
      throw new Error("401 invalid api key");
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
  __testing.setResolveRouterAccountRouteForTest();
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

async function compactUnder(params: { runModel: Model<Api> | undefined; accounts: string[]; sessionKey?: string }) {
  const plan = fixtureModel("plan-priced");
  const sessionManager = stubSessionManager();
  const listed = { ...modelFor(plan.provider, plan.id), cost: { ...LISTED } };
  setCompactionSafeguardRuntime(sessionManager, {
    model: listed,
    listedCost: { ...LISTED },
    agentDir: "/tmp/agent",
    authProfileId: params.accounts[0],
    activeOperationId: "test-operation",
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
  state.accounts = params.accounts;
  const ctx = {
    model: params.runModel,
    sessionManager,
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {} }), // secret-scan-ok: test fixture
    },
  };
  const result = (await compactionHandler()(compactionEvent(), ctx)) as { cancel?: boolean };
  expect(result.cancel).not.toBe(true);
  return seenCosts;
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

describe("the compaction safeguard prices each account it compacts under", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    const plan = fixtureModel("plan-priced");
    state.store = {
      version: 1,
      profiles: {
        [`${plan.provider}:flat`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(true) },
        [`${plan.provider}:metered`]: {
          type: "api_key",
          provider: plan.provider,
          metadata: accountPlanMetadata(false),
        },
      } as AuthProfileStore["profiles"],
    };
  });

  it("records the listed price after rotating off a plan account onto a per-token one", async () => {
    const plan = fixtureModel("plan-priced");
    // The run's own model, already priced for the run's plan account.
    const runModel = { ...modelFor(plan.provider, plan.id), cost: { ...ZERO } };

    const costs = await compactUnder({ runModel, accounts: [`${plan.provider}:flat`, `${plan.provider}:metered`] });

    expect(costs).toEqual([ZERO, LISTED]);
  });

  it("records zero after rotating off a per-token account onto a plan account", async () => {
    const plan = fixtureModel("plan-priced");
    const runModel = modelFor(plan.provider, plan.id);

    const costs = await compactUnder({ runModel, accounts: [`${plan.provider}:metered`, `${plan.provider}:flat`] });

    expect(costs).toEqual([LISTED, ZERO]);
  });

  it("prices an explicit compaction (no session model, the runtime's listed one) as its plan account", async () => {
    const plan = fixtureModel("plan-priced");

    const costs = await compactUnder({ runModel: undefined, accounts: [`${plan.provider}:flat`] });

    expect(costs).toEqual([ZERO]);
  });
});

describe("the session the compaction safeguard summarizes for", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    const plan = fixtureModel("plan-priced");
    state.store = {
      version: 1,
      profiles: {
        [`${plan.provider}:flat`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(true) },
      } as AuthProfileStore["profiles"],
    };
  });

  it("hands the run's session key to the summary, so the compactor's usage is recorded under it", async () => {
    const plan = fixtureModel("plan-priced");
    const runModel = { ...modelFor(plan.provider, plan.id), cost: { ...ZERO } };

    await compactUnder({ runModel, accounts: [`${plan.provider}:flat`], sessionKey: "agent:main:aa:chat" });

    expect(seenSessionKeys).toEqual(["agent:main:aa:chat"]);
  });
});

// Full-integration S5 (review P2-3): a session on a derived router account compacts on that same account. Each
// account the safeguard compacts under resolves its own route, so a rotation to an ordinary account sends plain ids.
describe("the compaction safeguard on a derived router account", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    const plan = fixtureModel("plan-priced");
    state.store = {
      version: 1,
      profiles: {
        [`${plan.provider}:a1`]: { type: "api_key", provider: plan.provider },
        [`${plan.provider}:metered`]: { type: "api_key", provider: plan.provider },
      } as AuthProfileStore["profiles"],
    };
  });

  it("hands each attempt's own account to the route, and the route to the summary", async () => {
    const plan = fixtureModel("plan-priced");
    const asked: unknown[] = [];
    __testing.setResolveRouterAccountRouteForTest((params) => {
      asked.push(params);
      return params.profileId === `${plan.provider}:a1`
        ? { route: { profileId: params.profileId, prefix: "a1" }, ref: "8640a1b2c3d4e5f6" }
        : undefined;
    });

    await compactUnder({
      runModel: modelFor(plan.provider, plan.id),
      accounts: [`${plan.provider}:a1`, `${plan.provider}:metered`],
    });

    expect(asked).toEqual([
      { provider: plan.provider, profileId: `${plan.provider}:a1`, modelId: plan.id, agentDir: "/tmp/agent" },
      { provider: plan.provider, profileId: `${plan.provider}:metered`, modelId: plan.id, agentDir: "/tmp/agent" },
    ]);
    // The first attempt (a1) failed and rotated: it carried the route, the ordinary account carries none.
    expect(seenRouterAccounts).toEqual([{ profileId: `${plan.provider}:a1`, prefix: "a1" }, undefined]);
  });
});

