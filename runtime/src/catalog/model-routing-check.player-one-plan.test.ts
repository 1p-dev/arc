// Player One AI (A-1201-11, A2): a catalogue reload never rewrites an operator's stored pins on Player One Provider.
// While a plan holds a model its one row stands in for the provider's own rows, which are hidden, not retired; and
// Player One AI itself is gone only while no plan holds a model. Either way the pin is passed over at run time and
// kept, so it serves again when the plan goes (or comes back).
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveRunPrimaryRefusal } from "../agents/model-selection.js";
import { applyPlayerOnePlanModel } from "../agents/providers/player-one-plan-models.js";
import { PLAYER_ONE_AI_MODEL_ID, PLAYER_ONE_PLAN_PROVIDER_ID } from "../canon/player-one-plans.js";
import { isCuratedModel, recommendedModelForProvider } from "./curated-models.js";
import { checkAndFixModelRouting } from "./model-routing-check.js";

const P1 = PLAYER_ONE_PLAN_PROVIDER_ID;
const REAL = recommendedModelForProvider(P1)!;
const PLAN_ROW = `${P1}/${PLAYER_ONE_AI_MODEL_ID}`;

const logger = { info: () => {}, warn: () => {} };

let tmpDir: string;
let configPath: string;
let previousConfigPath: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "p1ai-pins-"));
  configPath = nodePath.join(tmpDir, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
});

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

const PINS = {
  agents: {
    defaults: {
      model: { primary: `${P1}/${REAL}`, fallbacks: [PLAN_ROW, `${P1}/${REAL}`] },
      models: { [`${P1}/${REAL}`]: {}, [PLAN_ROW]: {} },
    },
    list: [{ id: "helper", model: PLAN_ROW }],
  },
};

function admitted(model: string) {
  return resolveRunPrimaryRefusal({
    provider: P1,
    model,
    disabledProviders: new Set(),
    allowAny: true,
    allowedKeys: new Set(),
    inCatalog: true,
  });
}

describe("a catalogue reload and the pins on Player One Provider", () => {
  it("leaves every pin byte for byte while a plan holds a model, and they resolve again when it goes", async () => {
    nodeFs.writeFileSync(configPath, JSON.stringify(PINS, null, 2), "utf-8");
    const before = nodeFs.readFileSync(configPath, "utf-8");

    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
    });
    expect(isCuratedModel(P1, REAL)).toBe(false);
    const withPlan = await checkAndFixModelRouting({ stateDir: tmpDir, logger, apply: true });
    expect(withPlan.edits).toEqual([]);
    expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
    // The hidden row is passed over at run time and kept; the plan row serves.
    expect(admitted(REAL)).toBe("plan_hides_model");
    expect(admitted(PLAYER_ONE_AI_MODEL_ID)).toBeNull();

    applyPlayerOnePlanModel(undefined);
    const withoutPlan = await checkAndFixModelRouting({ stateDir: tmpDir, logger, apply: true });
    expect(withoutPlan.edits).toEqual([]);
    expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
    // The real row is a row again, and Player One AI is passed over (kept) until a plan brings it back.
    expect(isCuratedModel(P1, REAL)).toBe(true);
    expect(admitted(REAL)).toBeNull();
    expect(admitted(PLAYER_ONE_AI_MODEL_ID)).toBe("plan_model_gone");
  });
});
