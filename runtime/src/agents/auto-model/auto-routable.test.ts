import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import { curatedAutoModelRows } from "../../catalog/curated-models.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "../routing/router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { autoHasRoutableChoice } from "./available.js";
import { chooseAutoModel } from "./choose.js";
import { autoModelInputs, autoWorkChoices } from "./run.js";

// Auto works only with what the one rule lets run by itself (Frank, 2026-11-14: "it ONLY works with routable
// stuff"). Its choices, its pin and the routes it pins for a kind of work all ask the rule, through the router
// (autoProvidersInRoutingOrder): it keeps no list of its own. Real stores and the shipped catalogue's rows, and a
// decision model that answers its favourite whenever it is offered, so a kept-out favourite can only lose by not
// being offered at all.

const FAVOURITE_PROVIDER = "anthropic";
const OTHER_PROVIDER = "google";

const favouriteRow = curatedAutoModelRows(FAVOURITE_PROVIDER)[0];
const otherRow = curatedAutoModelRows(OTHER_PROVIDER)[0];
const FAVOURITE = `${favouriteRow?.provider}/${favouriteRow?.id}`;
const OTHER = `${otherRow?.provider}/${otherRow?.id}`;

function accounts(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:work": { type: "api_key", provider: FAVOURITE_PROVIDER, key: "sk-a" }, // secret-scan-ok
      "google:key": { type: "api_key", provider: OTHER_PROVIDER, key: "sk-g" }, // secret-scan-ok
    },
    ...extra,
  };
}

function arrange(store: AuthProfileStore): void {
  saveAuthProfileStore(store);
  flushRouterCaches();
  _routerInternals.primedCatalogForTests = {
    known: new Set([FAVOURITE, OTHER]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [FAVOURITE_PROVIDER, favouriteRow?.id ?? ""],
      [OTHER_PROVIDER, otherRow?.id ?? ""],
    ]),
    signature: "auto-routable-fixture",
  };
}

type JudgeRequest = Parameters<typeof judgeFn>[0];

/** A decision model that answers the favourite's option whenever it is among those asked, else the first one. */
function favouringJudge(favouriteKey: string) {
  return vi.fn(async (request: JudgeRequest): Promise<JudgementResult> => {
    const question = request.questions.model;
    const options = question?.type === "choice" ? Object.keys(question.criteria) : [];
    const pick = options.includes(favouriteKey) ? favouriteKey : (options[0] ?? "");
    return {
      provider: "typesafe",
      model: "jev-1.13.0",
      latencyMs: 5,
      answers: {
        ...(options.length > 0
          ? { model: { type: "choice" as const, choice: pick, probabilities: { [pick]: 0.95 }, confidence: 0.9 } }
          : {}),
        effort: { type: "choice" as const, choice: "medium", probabilities: { medium: 1 }, confidence: 0.9 },
      },
    };
  });
}

async function autoPicks(): Promise<{ pinned?: string; offered: string[] }> {
  const inputs = autoModelInputs({ cfg: {} });
  const favouriteKey = inputs.choices.find((choice) =>
    choice.rows.some((row) => row.provider === FAVOURITE_PROVIDER),
  )?.key;
  const offered = inputs.choices.flatMap((choice) => choice.rows.map((row) => `${row.provider}/${row.id}`));
  const outcome = await chooseAutoModel(
    { prompt: "Refactor the billing module.", ...inputs },
    { judge: favouringJudge(favouriteKey ?? favouriteRow?.family ?? FAVOURITE) },
  );
  return { offered, ...(outcome.kind === "chosen" ? { pinned: `${outcome.provider}/${outcome.model}` } : {}) };
}

describe("Auto chooses and pins only what the rule lets run by itself", () => {
  let restoreEnv: (() => void) | undefined;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-routable-"));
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
    for (const id of [FAVOURITE_PROVIDER, OTHER_PROVIDER]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
  });

  afterEach(() => {
    restoreEnv?.();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("has a favourite to lose: with every account used automatically, Auto pins it", async () => {
    expect(favouriteRow && otherRow).toBeTruthy();
    arrange(accounts());
    expect((await autoPicks()).pinned).toBe(FAVOURITE);
  });

  it("never offers or pins the favourite while its account is kept out of chat, and chooses among the rest", async () => {
    arrange(accounts({ accountPlace: { "anthropic:work": "not_routable" } }));
    const picks = await autoPicks();
    expect(picks.offered.some((row) => row.startsWith(`${FAVOURITE_PROVIDER}/`))).toBe(false);
    expect(picks.pinned?.startsWith(`${OTHER_PROVIDER}/`)).toBe(true);
  });

  it("never offers or pins a favourite the operator blocked, nor one they allowed on a kept-out key that bills", async () => {
    arrange(accounts());
    setModelSwitch("chat", FAVOURITE, "never");
    flushRouterCaches();
    let picks = await autoPicks();
    expect(picks.offered).not.toContain(FAVOURITE);
    expect(picks.pinned).not.toBe(FAVOURITE);

    // Frank, 2026-11-16: an allowed model whose key bills and was never allowed for chat waits for the operator's OK.
    arrange(accounts({ accountPlace: { "anthropic:work": "not_routable" } }));
    setModelSwitch("chat", FAVOURITE, "always");
    flushRouterCaches();
    picks = await autoPicks();
    expect(picks.offered).not.toContain(FAVOURITE);

    // Allowed for chat, the key is the operator's yes: Auto offers and pins the favourite again.
    arrange(accounts({ accountPlace: { "anthropic:work": "routable" } }));
    flushRouterCaches();
    picks = await autoPicks();
    expect(picks.offered).toContain(FAVOURITE);
    expect(picks.pinned).toBe(FAVOURITE);
  });

  it("pins for a kind of work the route's first model the rule lets run, past a blocked one the rule names first", () => {
    arrange(accounts());
    writeRoutingTable({
      rules: [{ id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: [FAVOURITE, OTHER] } }],
    });
    setModelSwitch("chat", FAVOURITE, "never");
    flushRouterCaches();
    const work = autoWorkChoices({ cfg: {}, routeFor: (scope) => resolveRoute({ cfg: {}, context: { scope } }) });
    // The router keeps the blocked first model the operator wrote on purpose; Auto, choosing by itself, does not.
    expect(resolveRoute({ cfg: {}, context: { scope: "coding" } }).primary).toMatchObject({
      provider: FAVOURITE_PROVIDER,
    });
    expect(work).toHaveLength(1);
    expect(work[0]?.serve).toMatchObject({ pin: { provider: otherRow?.provider, model: otherRow?.id } });
  });

  it("has nothing to choose, so does not start, when no chat model is used automatically", () => {
    arrange(accounts({ accountPlace: { "anthropic:work": "not_routable", "google:key": "not_routable" } }));
    expect(autoHasRoutableChoice({})).toBe(false);
    expect(autoModelInputs({ cfg: {} }).choices).toEqual([]);
    arrange(accounts({ accountPlace: { "anthropic:work": "not_routable" } }));
    expect(autoHasRoutableChoice({})).toBe(true);
  });
});
