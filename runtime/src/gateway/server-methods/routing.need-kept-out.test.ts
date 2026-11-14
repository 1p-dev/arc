import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resetModelPicksForTests } from "../../agents/model-picks.js";
import { jobAccount, resolveModelForJob } from "../../agents/model-selection.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests, setSessionRoute } from "../../agents/routing/store.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { type ChatModelRow, jobSimulationContext, sanitizeContext } from "./routing.js";

/**
 * Roll 47a, checklist item 34: Simulate (`routing.test`) answered a cheap or fast job on a kept-out key with an
 * empty chain and no reason, while the run puts such a job in a chat on the chat's own model. Simulate now resolves
 * a chat's job as the run does (`jobSimulationContext`, then the same `resolveRoute`), and an empty answer says why.
 * Fixture providers ({L7}'s graded ones): API holds keys only, PLAN another account.
 */

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;
const CHAT = "agent:main:chat-item-34";

/** A chat pinned to API's work key, which is kept out of chat, as its session row carries it. */
const PINNED_ROW = { modelProvider: API, model: "l7-flagship", authProfileOverride: `${API}:work` };

function arrange(extra: Partial<AuthProfileStore> = {}): void {
  saveAuthProfileStore({
    version: 1,
    profiles: {
      [`${API}:work`]: { type: "api_key", provider: API, key: "sk-work" }, // secret-scan-ok
      [`${PLAN}:key`]: { type: "api_key", provider: PLAN, key: "sk-plan" }, // secret-scan-ok
    },
    accountPlace: { [`${API}:work`]: "not_routable" },
    ...extra,
  });
  resetModelPicksForTests();
  flushRouterCaches();
  const rows = [API, PLAN].flatMap((provider) =>
    ["l7-flagship", "l7-tiny", "l7-mini", "l7-small", "l7-ungraded", "plan-strong", "plan-quick"].map(
      (id) => `${provider}/${id}`,
    ),
  );
  _routerInternals.primedCatalogForTests = {
    known: new Set(rows),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "l7-flagship"],
      [PLAN, "plan-strong"],
    ]),
    signature: "routing-need-kept-out-fixture",
  };
}

/** What `routing.test` hands the router for this context. */
function simulate(raw: Record<string, unknown>, row: ChatModelRow | undefined = PINNED_ROW) {
  return resolveRoute({
    cfg: {},
    context: jobSimulationContext({ cfg: {}, context: sanitizeContext(raw), readChat: () => row }),
  });
}

/** What a real job of the chat gets: the titler's and the spoken reply's path. */
function runJob(need: "cheap" | "fast", row = PINNED_ROW) {
  const job = jobAccount({ cfg: {}, agentId: "main", session: row });
  return resolveModelForJob({
    cfg: {},
    agentId: "main",
    need,
    ...(job ? { account: job.account, attended: job.attended } : {}),
  });
}

let restoreEnv: (() => void) | undefined;

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-need-kept-out-"));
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
  for (const id of [API, PLAN]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
});

afterEach(() => {
  restoreEnv?.();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
});

describe("a cheap or fast job in a chat pinned to a kept-out key", () => {
  for (const need of ["fast", "cheap"] as const) {
    it(`runs on the chat's own model, and Simulate of that chat says so (${need})`, () => {
      arrange();
      const ran = runJob(need);
      expect(ran).toMatchObject({ ref: { provider: API, model: "l7-flagship" }, needSource: "session-model" });

      const simulated = simulate({ need, sessionId: CHAT });
      expect(simulated.source).toBe("need");
      expect(simulated.primary).toEqual(ran && "ref" in ran ? ran.ref : undefined);
      expect(simulated.needPick?.source).toBe("session-model");
      expect(simulated.needPick?.fellBack).toBe(ran && "fellBack" in ran ? ran.fellBack : undefined);

      // Naming the chat's account and model in the simulation answers the same.
      const named = simulate({ need, account: { provider: API, profileId: `${API}:work`, model: "l7-flagship" } });
      expect(named.primary).toEqual(simulated.primary);
      expect(named.needPick?.source).toBe("session-model");
    });
  }

  it("says the account's rows are not used automatically, not that none clears the need", () => {
    arrange();
    const ran = runJob("fast");
    expect(ran && "fellBack" in ran ? ran.fellBack : "").toContain("is used automatically on this account");
  });

  it("reads the chat's pin first, so a pinned chat that has not run yet simulates on its pin", () => {
    arrange();
    const unrun = { providerOverride: API, modelOverride: "l7-flagship", authProfileOverride: `${API}:work` };
    const simulated = simulate({ need: "fast", sessionId: CHAT }, unrun);
    expect(simulated.source).toBe("need");
    expect(simulated.primary).toEqual({ provider: API, model: "l7-flagship" });
    expect(simulated.needPick?.source).toBe("session-model");
    // The pin wins over what the chat last ran, as the next turn runs on the pin.
    const moved = simulate({ need: "fast", sessionId: CHAT }, { ...unrun, modelProvider: PLAN, model: "plan-strong" });
    expect(moved.primary).toEqual({ provider: API, model: "l7-flagship" });
    // A chat with no pin and no run is the default route's, as before.
    expect(simulate({ need: "fast", sessionId: CHAT }, {}).needPick?.source).not.toBe("session-model");
  });

  it("is resolved without the chat's own route, which is the chat's and not its jobs', as the run resolves it", async () => {
    arrange();
    await setSessionRoute(CHAT, { models: [`${PLAN}/plan-strong`] }, "operator");
    flushRouterCaches();
    const simulated = simulate({ need: "fast", sessionId: CHAT });
    expect(simulated.source).toBe("need");
    expect(simulated.primary).toEqual({ provider: API, model: "l7-flagship" });
    // The chat itself, simulated with no need, still runs on its own route.
    expect(simulate({ sessionId: CHAT }).primary).toEqual({ provider: PLAN, model: "plan-strong" });
  });
});

describe("an empty answer carries its reason", () => {
  it("names why when the account is named without the model a job runs beside", () => {
    arrange();
    const route = simulate({ need: "fast", account: { provider: API, profileId: `${API}:work` } });
    expect(route.primary).toBeUndefined();
    expect(route.source).toBe("none");
    const reason = route.source === "none" ? route.reason : "";
    expect(reason).toContain("is used automatically on this account");
    expect(reason).toContain("names no model of its own");
    expect(route.refused?.message).not.toContain("terms");
    // The run, asked the same way, answers the same sentence.
    const ran = resolveModelForJob({ cfg: {}, need: "fast", account: { provider: API, profileId: `${API}:work` } });
    expect(ran).toEqual({ refused: route.refused?.message });
  });

  it("names why when no provider is connected", () => {
    arrange({ profiles: {} });
    for (const id of [API, PLAN]) {
      upsertProvider({ id, type: id, enabled: false, discovery: false }, "operator");
    }
    flushRouterCaches();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary).toBeUndefined();
    expect(route.source === "none" ? route.reason : "").toBeTruthy();
  });
});
