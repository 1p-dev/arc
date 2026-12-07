/**
 * A routing rule whose every entry is off in Arc falls through to the default (Use in Arc, plan 05), and Simulate
 * (`routing.test`) says why in the words of the switch that did it: "not used in Arc (switched off in its account
 * window)", never "its accounts are used only when you pick them", which is the opposite of the truth (an account off
 * in Arc serves nothing, picked or not). Real handlers over real routing, providers and credential stores.
 * Fixture providers ({L7}'s graded ones): API holds the rule's two entries' accounts, PLAN the default's. The
 * catalogue Simulate primes from (`loadModelCatalog`) is these rows, so nothing outside the fixture is read.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resetModelPicksForTests } from "../../agents/model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { _routerInternals, flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { routingHandlers } from "./routing.js";

const catalogue = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
// Simulate primes the router from the model catalogue (`primeRouterCatalog`): these rows, never the real one.
vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: async () => catalogue.rows };
});

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;
const RULE_MODEL = `${API}/l7-flagship`;
const RULE_SECOND = `${API}/l7-tiny`;
const DEFAULT_MODEL = `${PLAN}/plan-strong`;
const OFF_WHY = "not used in Arc (switched off in its account window)";
const OFF = { allowed: false, by: "operator", at: "2026-12-07T00:00:00.000Z" };

type Reply = [boolean, Record<string, unknown>?, { message?: string }?];
type Simulated = {
  route: { source: string; primary?: { provider: string; model: string } };
  passedOver: Array<{ ref: string; reason: string; why: string }>;
};

const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as never;

async function simulate(agentId: string): Promise<Simulated> {
  let reply: Reply | undefined;
  await routingHandlers["routing.test"]({
    params: { context: { agentId } },
    respond: ((...args: Reply) => {
      reply = args;
    }) as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "req-1", method: "routing.test" },
    isWebchatConnect: () => false,
  } as never);
  expect(reply?.[0], JSON.stringify(reply?.[2])).toBe(true);
  return reply?.[1] as unknown as Simulated;
}

/** The route's source and model, with the whole answer as the message when it is not the one expected. */
function expectRoute(body: Simulated, source: string, model: string): void {
  const said = JSON.stringify({ route: body.route, passedOver: body.passedOver });
  expect(body.route.source, said).toBe(source);
  expect(body.route.primary, said).toBeDefined();
  expect(`${body.route.primary?.provider}/${body.route.primary?.model}`, said).toBe(model);
}

/**
 * Both providers' accounts, each placed for automatic use (so the kept-out providers read the store rather than return
 * early), and `extra` on top. No yes is kept: a kept yes would hold a key that bills until its use has its own yes.
 */
function arrange(extra: Partial<AuthProfileStore>): void {
  saveAuthProfileStore({
    version: 1,
    profiles: {
      [`${API}:work`]: { type: "api_key", provider: API, key: "sk-work" }, // secret-scan-ok
      [`${API}:home`]: { type: "api_key", provider: API, key: "sk-home" }, // secret-scan-ok
      [`${PLAN}:key`]: { type: "api_key", provider: PLAN, key: "sk-plan" }, // secret-scan-ok
    },
    accountPlace: { [`${API}:work`]: "routable", [`${API}:home`]: "routable", [`${PLAN}:key`]: "routable" },
    ...extra,
  });
  resetModelPicksForTests();
  flushRouterCaches();
  const rows = [RULE_MODEL, RULE_SECOND, DEFAULT_MODEL, `${PLAN}/plan-quick`];
  catalogue.rows = rows.map((ref) => ({
    provider: ref.slice(0, ref.indexOf("/")),
    id: ref.slice(ref.indexOf("/") + 1),
    name: ref,
    contextWindow: 200_000,
    input: ["text"],
  }));
  _routerInternals.primedCatalogForTests = {
    known: new Set(rows),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "l7-flagship"],
      [PLAN, "plan-strong"],
    ]),
    signature: "routing-not-used-in-arc-fixture",
  };
  writeRoutingTable({
    default: { models: [DEFAULT_MODEL] },
    rules: [
      { id: "agent-nova", when: [{ provider: "agent", value: "nova" }], use: { models: [RULE_MODEL, RULE_SECOND] } },
    ],
  });
  flushRouterCaches();
}

let restoreEnv: (() => void) | undefined;
let root: string;

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-not-used-in-arc-"));
  const stateDir = path.join(root, "state");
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
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  for (const id of [API, PLAN]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
});

afterEach(() => {
  restoreEnv?.();
  catalogue.rows = [];
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a rule whose every entry is off in Arc", () => {
  it("falls through to the default, and Simulate names the switch that did it", async () => {
    arrange({ arcUse: { [`${API}:work`]: OFF, [`${API}:home`]: OFF } });
    const body = await simulate("nova");
    expectRoute(body, "default", DEFAULT_MODEL);
    for (const ref of [RULE_MODEL, RULE_SECOND]) {
      expect(body.passedOver).toContainEqual({ ref, reason: "not_used_in_arc", why: OFF_WHY });
    }
    expect(body.passedOver.map((row) => row.reason)).not.toContain("account_not_routable");
  });

  it("is dropped the same on a store with no account places and no yes kept, where nothing is kept out", async () => {
    // The kept-out providers return nothing for such a store; the drop comes from the decider, not from them.
    arrange({ arcUse: { [`${API}:work`]: OFF, [`${API}:home`]: OFF }, accountPlace: undefined });
    const body = await simulate("nova");
    expectRoute(body, "default", DEFAULT_MODEL);
    for (const ref of [RULE_MODEL, RULE_SECOND]) {
      expect(body.passedOver).toContainEqual({ ref, reason: "not_used_in_arc", why: OFF_WHY });
    }
  });

  it("is told apart from accounts used only when picked, which keep their own words", async () => {
    arrange({
      accountPlace: { [`${API}:work`]: "not_routable", [`${API}:home`]: "not_routable", [`${PLAN}:key`]: "routable" },
    });
    const body = await simulate("nova");
    expectRoute(body, "default", DEFAULT_MODEL);
    for (const ref of [RULE_MODEL, RULE_SECOND]) {
      expect(body.passedOver).toContainEqual({
        ref,
        reason: "account_not_routable",
        why: "its accounts are used only when you pick them",
      });
    }
  });

  it("with one account still on, keeps the rule's model", async () => {
    arrange({ arcUse: { [`${API}:work`]: OFF } });
    const body = await simulate("nova");
    expectRoute(body, "rule", RULE_MODEL);
    expect(body.passedOver.map((row) => row.reason)).not.toContain("not_used_in_arc");
  });
});
