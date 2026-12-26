/**
 * audio_say in a chat whose account pool holds no speech account: the refusal names its case from the seam's structured
 * fields (reason `not-in-pool`, `poolName`), never from a sentence. Three cases: the chat's pool lacks voice (its own
 * pool named for the turn's own person, the reason only for an outsider, never an account id), the gateway still
 * starting, and no voice connected anywhere (today's words). The voice statuses come from the real seam over a real
 * routing.db, so the pool name and the outsider rule are the seam's own.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { productionProviderAccessDeps, type ProviderAccessDeps } from "../../agents/providers/provider-access.js";
import * as poolFenceSeen from "../../agents/routing/pool-fence-seen.js";
import * as poolsStore from "../../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isGatewayStarting } from "../../infra/boot-window.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { voiceConnectionStatus } from "../connection.js";
import { type AudioSayDeps, audioSayConnectionRefusalCode, resolveAudioSay } from "./audio-say.js";

const KEY = "fixture-voice-key"; // secret-scan-ok: inert fixture
const INSIDE = { outside: false, unattended: false };
const OUTSIDER = { outside: true, unattended: false };
const CFG = {} as PlayerOneConfig;

/** ElevenLabs and OpenAI each have an account, both in Default only; G1 holds a search account and no speech one. */
const VOICE_STORE = {
  version: 1,
  profiles: {
    "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: KEY },
    "openai:default": { type: "api_key", provider: "openai", key: KEY },
    "brave:g1": { type: "api_key", provider: "brave", key: KEY },
  },
} as unknown as AuthProfileStore;
const EMPTY_STORE = { version: 1, profiles: {} } as unknown as AuthProfileStore;

/** Account ids and labels the refusal must never carry: none of the operator's accounts, in any pool. */
const ACCOUNT_IDS = /elevenlabs:|openai:|brave:|\(API key\)|Default Pool/;

function writePool(id: string, name: string, accountOrder: string[]) {
  poolsStore.writeAccountPool({
    id,
    name,
    isDefault: id === poolsStore.DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  } as Parameters<typeof poolsStore.writeAccountPool>[0]);
}

function accessDeps(held: AuthProfileStore): ProviderAccessDeps {
  return { ...productionProviderAccessDeps, authStore: () => held, providerRow: () => undefined };
}

function sayDeps(
  held: AuthProfileStore,
  turnContext: { outside: boolean; unattended: boolean; poolId: string },
  starting = false,
): AudioSayDeps {
  const status: AudioSayDeps["status"] = (provider) =>
    voiceConnectionStatus(provider, { cfg: CFG, turnContext }, accessDeps(held));
  return {
    agentVoice: undefined,
    connected: ["elevenlabs", "openai"].filter((provider) => status(provider).connected),
    status,
    speechOrder: () => {
      throw new Error("no list is read when no voice can serve");
    },
    turnedOff: () => false,
    turnedOffMessage: (provider) => `${provider} is turned off`,
    starting: () => starting,
  };
}

function refusalOf(route: ReturnType<typeof resolveAudioSay>) {
  if (!("refusal" in route)) {
    throw new Error("expected a refusal");
  }
  return route.refusal;
}

describe("audio_say names why no voice can serve", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "p1-audio-say-pool-"));
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    writePool("default", "Default Pool", ["elevenlabs:default", "openai:default"]);
    writePool("g1", "G1", ["brave:g1"]);
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the chat's own pool by its label when that pool has no speech account", () => {
    const refusal = refusalOf(
      resolveAudioSay({ agentId: "main", request: {} }, sayDeps(VOICE_STORE, { ...INSIDE, poolId: "g1" })),
    );
    expect(refusal.code).toBe("provider_not_in_pool");
    expect(refusal.message).toBe(
      "This chat's pool G1 has no speech account. Switch the chat's pool, or add a speech account to G1.",
    );
    expect(refusal.details).toEqual({ reason: "not-in-pool", pool: "G1" });
    // Never the raw pool id, another pool, or an account.
    expect(JSON.stringify(refusal)).not.toMatch(ACCOUNT_IDS);
    expect(refusal.message).not.toMatch(/g1\b|not connected/);
  });

  it("refuses a provider the call names the same way, still naming no account", () => {
    const refusal = refusalOf(
      resolveAudioSay(
        { agentId: "main", request: { provider: "elevenlabs" } },
        sayDeps(VOICE_STORE, { ...INSIDE, poolId: "g1" }),
      ),
    );
    expect(refusal.code).toBe("provider_not_in_pool");
    expect(refusal.message).toContain("This chat's pool G1 has no speech account.");
    expect(JSON.stringify(refusal)).not.toMatch(ACCOUNT_IDS);
    expect(audioSayConnectionRefusalCode("not-in-pool")).toBe("provider_not_in_pool");
  });

  it("names only the chat's pool when the agent's own voice is on a provider the pool lacks, never another pool's account", () => {
    // G1 holds OpenAI's account, so voice can serve there, but not the agent's own voice, on ElevenLabs.
    writePool("g1", "G1", ["openai:default", "brave:g1"]);
    const ownVoice = { ttsProvider: "elevenlabs" } as AudioSayDeps["agentVoice"];
    const inside = sayDeps(VOICE_STORE, { ...INSIDE, poolId: "g1" });
    expect(inside.connected).toEqual(["openai"]);
    const owner = refusalOf(resolveAudioSay({ agentId: "main", request: {} }, { ...inside, agentVoice: ownVoice }));
    expect(owner.code).toBe("agent_voice_unavailable");
    expect(owner.message).toContain("this chat's pool G1 has no account for it");
    expect(owner.details).toEqual({ provider: "elevenlabs", reason: "not-in-pool", pool: "G1" });
    expect(JSON.stringify(owner)).not.toMatch(ACCOUNT_IDS);

    const outside = sayDeps(VOICE_STORE, { ...OUTSIDER, poolId: "g1" });
    const outsider = refusalOf(resolveAudioSay({ agentId: "main", request: {} }, { ...outside, agentVoice: ownVoice }));
    expect(outsider.message).toBe("This agent's own voice can't speak in this chat's account pool.");
    expect(outsider.details).toEqual({ provider: "elevenlabs", reason: "not-in-pool" });
    expect(JSON.stringify(outsider)).not.toMatch(ACCOUNT_IDS);
    expect(JSON.stringify(outsider)).not.toMatch(/G1/);
  });

  it("tells a non-owner the reason only: no account id, no pool name", () => {
    const turn = { ...OUTSIDER, poolId: "g1" };
    // The seam sets no pool name for an outsider's turn.
    const status = voiceConnectionStatus("elevenlabs", { cfg: CFG, turnContext: turn }, accessDeps(VOICE_STORE));
    expect(status).toMatchObject({ connected: false, reason: "not-in-pool" });
    expect("poolName" in status).toBe(false);
    for (const request of [{}, { provider: "openai" }]) {
      const route = resolveAudioSay({ agentId: "main", request }, sayDeps(VOICE_STORE, turn));
      const refusal = refusalOf(route);
      expect(refusal.code).toBe("provider_not_in_pool");
      expect(refusal.message).toBe("This chat's account pool has no speech account.");
      expect(refusal.details).toEqual({ reason: "not-in-pool" });
      expect(JSON.stringify({ refusal, answer: route.answer.refusal })).not.toMatch(ACCOUNT_IDS);
      expect(JSON.stringify(refusal)).not.toMatch(/G1/);
    }
  });

  it("says voice is still starting in the boot window, and only there", () => {
    const turn = { ...INSIDE, poolId: "default" };
    const starting = refusalOf(resolveAudioSay({ agentId: "main", request: {} }, sayDeps(EMPTY_STORE, turn, true)));
    expect(starting.code).toBe("voice_starting");
    expect(starting.message).toBe("Voice is still starting; try again in a moment.");
    // After the boot, nothing connected is today's words, never "starting".
    const after = refusalOf(resolveAudioSay({ agentId: "main", request: {} }, sayDeps(EMPTY_STORE, turn, false)));
    expect(after.code).toBe("provider_not_connected");
    // A pool without speech is the pool's case in the boot window too, and after it.
    for (const boot of [true, false]) {
      const pool = refusalOf(
        resolveAudioSay({ agentId: "main", request: {} }, sayDeps(VOICE_STORE, { ...INSIDE, poolId: "g1" }, boot)),
      );
      expect(pool.code).toBe("provider_not_in_pool");
    }
  });

  it("reports a resting account in the pool by its real reason instead of missing from the pool", () => {
    writePool("g1", "G1", ["openai:default", "brave:g1"]);
    const restingStore = {
      ...VOICE_STORE,
      usageStats: {
        "openai:default": { cooldownUntil: Date.now() + 60_000 },
      },
    } as unknown as AuthProfileStore;
    const refusal = refusalOf(
      resolveAudioSay({ agentId: "main", request: {} }, sayDeps(restingStore, { ...INSIDE, poolId: "g1" })),
    );
    expect(refusal.code).toBe("provider_not_connected");
    expect(refusal.details).toEqual({ provider: "openai", reason: "unavailable" });
    expect(refusal.message).toContain("OpenAI has no account that can serve right now");
    expect(refusal.message).not.toContain("has no speech account");
    expect(JSON.stringify(refusal)).not.toMatch(ACCOUNT_IDS);
  });

  it("keeps today's words when no voice provider is connected anywhere", () => {
    const refusal = refusalOf(
      resolveAudioSay({ agentId: "main", request: {} }, sayDeps(EMPTY_STORE, { ...INSIDE, poolId: "g1" })),
    );
    expect(refusal.code).toBe("provider_not_connected");
    expect(refusal.message).toMatch(/^No voice provider is connected\./);
  });

  it("reads the boot window from the gateway's warm-up state: starting only while it says so", () => {
    const g = globalThis as Record<string, unknown>;
    const saved = g.__gatewayWarmupState;
    try {
      delete g.__gatewayWarmupState;
      expect(isGatewayStarting()).toBe(false);
      for (const [status, expected] of [
        ["idle", false],
        ["starting", true],
        ["ready", false],
        ["failed", false],
      ] as const) {
        g.__gatewayWarmupState = { status };
        expect(isGatewayStarting()).toBe(expected);
      }
    } finally {
      if (saved === undefined) {
        delete g.__gatewayWarmupState;
      } else {
        g.__gatewayWarmupState = saved;
      }
    }
  });
});
