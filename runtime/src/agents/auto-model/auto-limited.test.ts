import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import { curatedAutoModelRows } from "../../catalog/curated-models.js";
import { mergeSessionEntryPreservingLoadState } from "../../config/sessions/merge-load-state.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "../routing/router.js";
import { setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";

// An Auto pick limited to some models stays limited when all of them are skipped: Auto pins nothing, and routing's own
// answer serves. Real stores, the shipped catalogue's rows, and a decision model that takes the first option offered.

const judge = vi.hoisted(() => vi.fn());
vi.mock("../../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../judge/service.js")>()),
  judge,
}));

import { askAutoBeforeTurn } from "./ask.js";

type JudgeRequest = Parameters<typeof judgeFn>[0];

const LISTED_PROVIDER = "anthropic";
const OTHER_PROVIDER = "google";
const listedRow = curatedAutoModelRows(LISTED_PROVIDER)[0];
const otherRow = curatedAutoModelRows(OTHER_PROVIDER)[0];
const LISTED = `${listedRow?.provider}/${listedRow?.id}`;
const OTHER = `${otherRow?.provider}/${otherRow?.id}`;

const limitedRule = (models?: string[]): ModelRoutingConfig => ({
  rules: [
    { id: "coder", when: [{ provider: "agent", value: "coder" }], use: { auto: true, ...(models ? { models } : {}) } },
  ],
  default: { models: [OTHER] },
});

/** One chat's first turn under this routing table: what Auto pinned, and what routing answers by itself. */
async function firstTurn(table: ModelRoutingConfig, flags: Partial<SessionEntry> = {}) {
  writeRoutingTable(table);
  const context = { agentId: "coder" };
  const route = resolveRoute({ cfg: {}, context });
  const entry: SessionEntry = { sessionId: "limited-auto", updatedAt: Date.now(), ...flags };
  let stored: SessionEntry = { ...entry };
  await askAutoBeforeTurn({
    cfg: {},
    agentDir: os.tmpdir(),
    agentId: "coder",
    entry,
    sessionKey: "agent:coder:main",
    canPersist: true,
    route,
    routingContext: context,
    prompt: "Refactor the billing module.",
    callerNamedModel: false,
    // As both callers save it: this copy merged over the stored row.
    persist: async (saved) => {
      stored = mergeSessionEntryPreservingLoadState(stored, saved);
    },
    log: { info: () => {}, warn: () => {} } as never,
    autoLog: { info: () => {} } as never,
  });
  return { pinned: entry.modelOverride, route, entry, stored };
}

describe("an Auto pick limited to some models", () => {
  let restoreEnv: (() => void) | undefined;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-limited-"));
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    restoreEnv = () => {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    };
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    for (const id of [LISTED_PROVIDER, OTHER_PROVIDER]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:work": { type: "api_key", provider: LISTED_PROVIDER, key: "sk-a" }, // secret-scan-ok
        "google:key": { type: "api_key", provider: OTHER_PROVIDER, key: "sk-g" }, // secret-scan-ok
      },
    });
    flushRouterCaches();
    _routerInternals.primedCatalogForTests = {
      known: new Set([LISTED, OTHER]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        [LISTED_PROVIDER, listedRow?.id ?? ""],
        [OTHER_PROVIDER, otherRow?.id ?? ""],
      ]),
      signature: "auto-limited-fixture",
    };
    judge.mockReset();
    judge.mockImplementation(async (request: JudgeRequest): Promise<JudgementResult> => {
      const question = request.questions.model;
      const pick = question?.type === "choice" ? (Object.keys(question.criteria)[0] ?? "") : "";
      return {
        provider: "typesafe",
        model: "decision-fixture",
        latencyMs: 5,
        answers: {
          ...(pick
            ? { model: { type: "choice" as const, choice: pick, probabilities: { [pick]: 1 }, confidence: 0.9 } }
            : {}),
          effort: { type: "choice" as const, choice: "medium", probabilities: { medium: 1 }, confidence: 0.9 },
        },
      };
    });
  });

  afterEach(() => {
    restoreEnv?.();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("chooses its listed model while that model is usable", async () => {
    expect(listedRow && otherRow).toBeTruthy();
    expect((await firstTurn(limitedRule([LISTED]))).pinned).toBe(listedRow?.id);
  });

  it.each([
    ["an ordinary chat", {}],
    ["a chat an agent started on Auto", { autoModelPending: true, autoModelStartedByAgent: true }],
  ] as const)("pins nothing for %s when all of a rule's models are skipped", async (_label, flags) => {
    setModelIgnored(LISTED, true);
    const { pinned, route } = await firstTurn(limitedRule([LISTED]), flags);
    expect(pinned).toBeUndefined();
    expect(judge).not.toHaveBeenCalled();
    expect(route.source).toBe("default");
    expect(route.primary).toEqual({ provider: otherRow?.provider, model: otherRow?.id });
  });

  it.each([
    ["an ordinary chat", {}],
    ["a chat the operator started on Auto", { autoModelPending: true }],
  ] as const)("pins nothing for %s when all of the default's models are skipped", async (_label, flags) => {
    setModelIgnored(LISTED, true);
    const { pinned } = await firstTurn({ default: { auto: true, models: [LISTED] } }, flags);
    expect(pinned).toBeUndefined();
    expect(judge).not.toHaveBeenCalled();
  });

  it("takes off a fast mode turned on before it chose, in the stored chat too, and keeps one turned off", async () => {
    const on = await firstTurn(limitedRule([LISTED]), { fastMode: true, fastModeCostShown: true });
    expect(on.pinned).toBe(listedRow?.id);
    expect(on.stored.modelOverride).toBe(listedRow?.id);
    expect(on.stored.fastMode).toBeUndefined();
    expect(on.stored.fastModeCostShown).toBeUndefined();
    expect(on.entry).not.toHaveProperty("fastMode");

    const off = await firstTurn(limitedRule([LISTED]), { fastMode: false });
    expect(off.stored.fastMode).toBe(false);
  });

  it("leaves fast mode on in a chat whose model is already picked, where Auto does not choose", async () => {
    const picked = { modelOverride: otherRow?.id, providerOverride: OTHER_PROVIDER };
    const { entry } = await firstTurn(limitedRule([LISTED]), { ...picked, fastMode: true, fastModeCostShown: true });
    expect(entry).toMatchObject({ ...picked, fastMode: true, fastModeCostShown: true });
  });

  it("still chooses among every usable model when it lists none", async () => {
    setModelIgnored(LISTED, true);
    const { pinned } = await firstTurn(limitedRule());
    expect(judge).toHaveBeenCalledTimes(1);
    expect(pinned).toBeDefined();
    expect(pinned).not.toBe(listedRow?.id);
  });
});
