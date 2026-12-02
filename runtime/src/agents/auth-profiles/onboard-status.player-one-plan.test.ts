/**
 * T-4f8b92c1e307: after a Player One AI plan is removed (automatically on own-AI connect or by hand),
 * `providers.db` keeps the `player-one-provider` row solely to hold `meta.planCheck` (`removedPlanIds`,
 * `plans`, `okRevision`). `checkOnboardStatus` must not surface that unkeyed marker row as a ghost
 * `player-one-provider:config` account or set `hasCredentials: true`, while keyed `player-one-provider`
 * accounts (plan accounts and operator API keys) continue to appear normally.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { closeProvidersStore, getProvider, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { checkOnboardStatus } from "./onboard-status.js";

const OWN_AI_PROFILE = "trial-own-ai:default";
const P1_OPERATOR_PROFILE = "player-one-provider:default";
const P1_PLAN_PROFILE = "player-one-provider:plan-free-trial";
const TEST_KEY = "inert-test-key"; // secret-scan-ok: inert fixture

describe("onboard.status: unkeyed player-one-provider plan-check marker row", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;

  function writeProfiles(profiles: Record<string, unknown>): void {
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf-8");
  }

  function seedPlanMarkerRow(): void {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: {
          planCheck: {
            at: 1_765_000_000_000,
            outcome: "ok",
            trigger: "claim",
            removedPlanIds: ["free-trial"],
            plans: [{ id: "free-trial", name: "Free trial" }],
          },
        },
      },
      "plan-check",
    );
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-p1-ghost-row-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("hides the unkeyed player-one-provider marker row when no accounts remain and preserves meta.planCheck", () => {
    writeProfiles({});
    seedPlanMarkerRow();

    const status = checkOnboardStatus(stateDir);
    expect(status.providers).toEqual([]);
    expect(status.sources).toEqual([]);
    expect(status.hasCredentials).toBe(false);
    expect(getProvider("player-one-provider")?.meta).toMatchObject({
      planCheck: { removedPlanIds: ["free-trial"] },
    });
  });

  it("omits the ghost row beside an own-AI account after automatic plan removal", () => {
    writeProfiles({
      [OWN_AI_PROFILE]: { type: "api_key", provider: "trial-own-ai", key: TEST_KEY },
    });
    seedPlanMarkerRow();

    const status = checkOnboardStatus(stateDir);
    expect(status.providers.map((row) => row.id)).toEqual([OWN_AI_PROFILE]);
    expect(status.hasCredentials).toBe(true);
  });

  it("counts a plan-only install as onboarded with hasCredentials=true and shows the plan row", () => {
    writeProfiles({
      [P1_PLAN_PROFILE]: {
        type: "api_key",
        provider: "player-one-provider",
        key: TEST_KEY,
        metadata: { playerOnePlanId: "free-trial", playerOnePlanName: "Free trial" },
      },
    });
    seedPlanMarkerRow();

    const status = checkOnboardStatus(stateDir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toEqual([`profile:${P1_PLAN_PROFILE}`]);
    expect(status.providers.map((row) => row.id)).toEqual([P1_PLAN_PROFILE]);
  });

  it("keeps keyed player-one-provider accounts (operator API key and active plan account)", () => {
    writeProfiles({
      [P1_OPERATOR_PROFILE]: { type: "api_key", provider: "player-one-provider", key: TEST_KEY },
      [P1_PLAN_PROFILE]: {
        type: "api_key",
        provider: "player-one-provider",
        key: TEST_KEY,
        metadata: { playerOnePlanId: "free-trial", playerOnePlanName: "Free trial" },
      },
    });
    seedPlanMarkerRow();

    const status = checkOnboardStatus(stateDir);
    expect(status.providers.map((row) => row.id).toSorted()).toEqual([P1_OPERATOR_PROFILE, P1_PLAN_PROFILE]);
  });
});
