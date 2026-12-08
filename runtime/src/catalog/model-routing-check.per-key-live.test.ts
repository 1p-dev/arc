// T-1208: a pin on a live-only Player One Provider model survives a restart before the first re-fetch, because boot
// repair reads the persisted `router-model-lists.json` and leaves active per-key router pins untouched.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetAccountModelListsForTests } from "../agents/providers/router-account-lists.js";
import { PLAYER_ONE_PROVIDER_ID } from "../canon/player-one-plans.js";
import { checkAndFixModelRouting } from "./model-routing-check.js";

const P1 = PLAYER_ONE_PROVIDER_ID;
const LIVE_ONLY_MODEL = "claude-opus-4-8";
const logger = { info: () => {}, warn: () => {} };

let tmpDir: string;
let configPath: string;
let listsPath: string;
let previousConfigPath: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "p1-per-key-restart-"));
  configPath = nodePath.join(tmpDir, "1p.json");
  listsPath = nodePath.join(tmpDir, "router-model-lists.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  resetAccountModelListsForTests(listsPath);
});

afterEach(() => {
  resetAccountModelListsForTests();
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("boot routing check with persisted per-key router model lists", () => {
  it("keeps a pin and per-model settings on a live-only model across a restart before the first re-fetch", async () => {
    // Simulate a previous process having persisted router-model-lists.json, then a fresh restart with cold memory.
    nodeFs.writeFileSync(
      listsPath,
      JSON.stringify(
        {
          version: 1,
          providers: {
            [P1]: {
              [`${P1}:default`]: {
                models: [
                  {
                    id: LIVE_ONLY_MODEL,
                    name: LIVE_ONLY_MODEL,
                    reasoning: true,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 200_000,
                    maxTokens: 8_192, // secret-scan-ok: test model output limit
                  },
                ],
                fetchedAt: Date.now(),
              },
            },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );
    resetAccountModelListsForTests(listsPath);

    const config = {
      agents: {
        defaults: {
          model: { primary: `${P1}/${LIVE_ONLY_MODEL}`, fallbacks: [`${P1}/${LIVE_ONLY_MODEL}`] },
          models: { [`${P1}/${LIVE_ONLY_MODEL}`]: { alias: "live-pin" } },
        },
        list: [{ id: "worker", model: `${P1}/${LIVE_ONLY_MODEL}` }],
      },
    };
    nodeFs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
    const before = nodeFs.readFileSync(configPath, "utf-8");

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger, apply: true });
    expect(result.edits).toEqual([]);
    expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("still repairs an unknown Player One Provider pin before any account has ever listed", async () => {
    const config = {
      agents: {
        defaults: {
          model: { primary: `${P1}/${LIVE_ONLY_MODEL}` },
        },
      },
    };
    nodeFs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");

    const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger, apply: true });
    expect(result.edits.length).toBeGreaterThan(0);
  });
});
