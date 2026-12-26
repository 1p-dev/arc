// Media read-back reads and writes the shared account store.
//
// v0.3.280 shakedown on the Kubernetes dev tenant: every image describe and
// PDF read asked Anthropic first and got `403 permission_error: OAuth
// authentication is currently not allowed for this organization`, then fell
// back to Gemini. The chat walk had already disabled that account
// (`auth_permanent`, window=disabled, in the tenant log), but the media walk
// never looked at the store and never wrote to it, so it paid the 403 on every
// call. The store and the reporter here are the real ones; only the disk under
// them is doubled, by behaviour, so a later walk reads what an earlier one
// wrote (the harness of model-fallback.probe-floor.test.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";

const harness = vi.hoisted(() => ({ disk: null as unknown }));

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return {
    ...actual,
    updateAuthProfileStoreWithLock: async (params: {
      updater: (store: AuthProfileStore) => boolean | Promise<boolean>;
    }) => {
      const disk = harness.disk as AuthProfileStore | null;
      if (!disk) {
        return null;
      }
      return (await params.updater(disk)) ? disk : null;
    },
  };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithImageModelFallback: ModelFallbackModule["runWithImageModelFallback"];
let makeCfg: FixtureModule["makeModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const NOW = 1_700_000_000_000;
const KIND = "image-description";
const ANTHROPIC_PROFILE = "anthropic:org-oauth";
const GOOGLE_PROFILE = "google:default";

/** The 403 the tenant logged, as pi-ai hands it back. */
const ORG_REFUSES_OAUTH =
  '403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}';

function makeDisk(anthropicStats: Record<string, unknown> = { errorCount: 0 }): AuthProfileStore {
  const disk: AuthProfileStore = {
    version: 1,
    profiles: {
      // A credential is required: a credential-less profile is ineligible and
      // never reaches any cooldown decision (see the account-wide test).
      [ANTHROPIC_PROFILE]: { provider: "anthropic", type: "api_key", key: "test-anthropic", label: "Org" },
      [GOOGLE_PROFILE]: { provider: "google", type: "api_key", key: "test-google", label: "Gemini" },
    } as AuthProfileStore["profiles"],
    usageStats: {
      [ANTHROPIC_PROFILE]: anthropicStats,
      [GOOGLE_PROFILE]: { errorCount: 0 },
    } as AuthProfileStore["usageStats"],
  };
  harness.disk = disk;
  return disk;
}

function mediaCfg(fallbacks = ["google/gemini-2.5-flash"]): PlayerOneConfig {
  return makeCfg({
    agents: {
      defaults: {
        imageModel: { primary: "anthropic/claude-opus-5-5", fallbacks },
      },
    },
  } as unknown as Partial<PlayerOneConfig>);
}

function mediaRun() {
  return vi.fn(async (provider: string, model: string) => {
    if (provider === "anthropic") {
      throw new Error(ORG_REFUSES_OAUTH);
    }
    return `${provider}/${model} described it`;
  });
}

describe("runWithImageModelFallback and the account store", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithImageModelFallback = modelFallbackModule.runWithImageModelFallback;
    makeCfg = fixtureModule.makeModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
  });

  afterEach(() => {
    Date.now = realDateNow;
    resetFixture();
    harness.disk = null;
    vi.clearAllMocks();
  });

  it("passes over a provider whose only account the store has disabled", async () => {
    const disk = makeDisk({
      errorCount: 1,
      disabledUntil: NOW + 6 * 60 * 60 * 1000,
      disabledReason: "auth_permanent",
    });
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const run = mediaRun();

    const result = await runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run });

    expect(run.mock.calls.map(([provider]) => provider)).toEqual(["google"]);
    expect(result.provider).toBe("google");
    expect(result.attempts[0]).toMatchObject({ provider: "anthropic", reason: "auth_permanent" });
    expect(result.attempts[0]?.dispatched).toBeUndefined();
  });

  it.each([true, false])(
    "names a resting account by its stand-in only for a sandboxed call (sandboxed: %s)",
    async (sandboxed) => {
      const disk = makeDisk({
        errorCount: 0,
        usageCooldownUntil: NOW + 60 * 60 * 1000,
        usageCooldownReason: "weekly-limit",
      });
      mockedEnsureAuthProfileStore.mockReturnValue(disk);
      const result = await runWithImageModelFallback({
        cfg: mediaCfg(),
        agentDir: "/agent",
        kind: KIND,
        run: mediaRun(),
        ...(sandboxed ? { sandboxed: true } : {}),
      });
      const said = String(result.attempts[0]?.error);
      expect(said).toMatch(/usage limit/);
      if (sandboxed) {
        expect(said).not.toMatch(/Org|org-oauth/);
        expect(said).toMatch(/anthropic:acct-[0-9a-f]+/);
      } else {
        expect(said).toMatch(/Org|org-oauth/);
      }
    },
  );

  it("records the refusal against the account, so the next call does not ask again", async () => {
    const disk = makeDisk();
    mockedEnsureAuthProfileStore.mockReturnValue(disk);

    const first = mediaRun();
    const firstResult = await runWithImageModelFallback({
      cfg: mediaCfg(),
      agentDir: "/agent",
      kind: KIND,
      run: first,
    });
    expect(first.mock.calls.map(([provider]) => provider)).toEqual(["anthropic", "google"]);
    expect(firstResult.provider).toBe("google");
    expect(disk.usageStats?.[ANTHROPIC_PROFILE]).toMatchObject({ disabledReason: "auth_permanent" });

    const second = mediaRun();
    await runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run: second });
    expect(second.mock.calls.map(([provider]) => provider)).toEqual(["google"]);
  });

  it("keeps the organisation's refusal code with the disable, so the health card can say what it is", async () => {
    // v0.3.282 shakedown: the card for this account said "Reconnect Claude".
    // Reconnecting signs in to the same refusal; the code says why.
    const disk = makeDisk();
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    await runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run: mediaRun() });
    expect(disk.usageStats?.[ANTHROPIC_PROFILE]).toMatchObject({
      disabledReason: "auth_permanent",
      disabledCode: "oauth_not_allowed_for_organization",
    });

    const { buildProviderHealthSnapshot } = await import("../gateway/server-methods/provider-health.js");
    const issue = buildProviderHealthSnapshot(disk, NOW).issues.find((entry) => entry.profileId === ANTHROPIC_PROFILE);
    expect(issue).toMatchObject({
      reason: "auth_permanent",
      title: "Claude sign-in blocked by the organisation",
      action: "replace_credential",
      actionLabel: "Add a Claude API key",
    });
    expect(issue?.message).toContain("reconnecting will not help");
    expect(issue?.message).toContain("Add a Claude API key under Admin → Accounts");
    expect(`${issue?.title} ${issue?.actionLabel}`).not.toMatch(/Reconnect/);
  });

  it("reads the next picture on another account while a router rests the first after an overload, and on the first again when alone", async () => {
    const FIRST = "cliproxy:first";
    const SECOND = "cliproxy:second";
    const { resolveAuthProfileOrderForUse } = await import("./auth-profiles/order.js");
    const cfg = makeCfg({
      agents: { defaults: { imageModel: { primary: "cliproxy/claude-opus-5-5", fallbacks: [] } } },
    } as unknown as Partial<PlayerOneConfig>);
    const disk = makeDisk();
    for (const id of [FIRST, SECOND]) {
      disk.profiles[id] = { provider: "cliproxy", type: "api_key", key: `test-${id}` };
    }
    disk.order = { cliproxy: [FIRST, SECOND] };
    disk.accountKindPlaces = {
      [FIRST]: { places: { [KIND]: "routable" } },
      [SECOND]: { places: { [KIND]: "routable" } },
    };
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const asked: Array<string | undefined> = [];
    // The key pick media makes (`resolveApiKeyForProvider`): the first account of this same order.
    const describePicture = vi.fn(async (provider: string, model: string) => {
      const account = resolveAuthProfileOrderForUse({
        cfg,
        store: disk,
        provider,
        modelId: model,
        routableFor: KIND,
        use: "automatic",
      }).order[0];
      asked.push(account);
      if (account === FIRST) {
        throw new Error(
          '503 {"error":{"message":"auth_unavailable: no auth available (last upstream error: overloaded_error: Overloaded)"}}',
        );
      }
      return "described";
    });
    const read = () => runWithImageModelFallback({ cfg, agentDir: "/agent", kind: KIND, run: describePicture });

    await expect(read()).rejects.toThrow();
    expect((await read()).result).toBe("described");
    expect(asked).toEqual([FIRST, SECOND]);
    expect(disk.usageStats?.[FIRST]?.modelCooldowns).toBeUndefined();

    delete disk.profiles[SECOND];
    disk.order = { cliproxy: [FIRST] };
    await expect(read()).rejects.toThrow();
    expect(asked).toEqual([FIRST, SECOND, FIRST]);
  });

  it("still tries the last candidate, so a single-provider setup can recover", async () => {
    const disk = makeDisk({
      errorCount: 1,
      disabledUntil: NOW + 6 * 60 * 60 * 1000,
      disabledReason: "auth_permanent",
    });
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const run = vi.fn(async () => "recovered");

    const result = await runWithImageModelFallback({ cfg: mediaCfg([]), agentDir: "/agent", kind: KIND, run });

    expect(run).toHaveBeenCalledWith("anthropic", "claude-opus-5-5", { onPurpose: false });
    expect(result.result).toBe("recovered");
  });

  it("reads and reports against the account the call's kind picks: a key kept out of reading PDFs is not the PDF's", async () => {
    // Two Anthropic keys: the first in the account order is kept out of reading PDFs, so the PDF tool's key pick
    // (kind pdf-reading) runs on the second. The walk names the same kind, so the refusal lands on that second key.
    const KEPT_OUT = "anthropic:pdf-out";
    const disk = makeDisk();
    disk.profiles[KEPT_OUT] = { provider: "anthropic", type: "api_key", key: "test-kept-out" };
    disk.order = { anthropic: [KEPT_OUT, ANTHROPIC_PROFILE] };
    // A stored places record without an entry for a kind that bills means that use waits for the operator's yes
    // (the gained-kind rule), so the key's place for describing images is written: it was allowed for that.
    disk.accountKindPlaces = { [KEPT_OUT]: { places: { "pdf-reading": "not_routable", [KIND]: "routable" } } };
    mockedEnsureAuthProfileStore.mockReturnValue(disk);

    await runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: "pdf-reading", run: mediaRun() });

    expect(disk.usageStats?.[ANTHROPIC_PROFILE]).toMatchObject({ disabledReason: "auth_permanent" });
    expect(disk.usageStats?.[KEPT_OUT]?.disabledReason).toBeUndefined();

    // Describing images may use the first key, so there the same refusal is its.
    await runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run: mediaRun() });
    expect(disk.usageStats?.[KEPT_OUT]).toMatchObject({ disabledReason: "auth_permanent" });
  });

  it("passes over, without a call, a provider it chose by itself whose every account is kept out of the kind", async () => {
    const disk = makeDisk();
    disk.accountKindPlaces = { [ANTHROPIC_PROFILE]: { places: { "pdf-reading": "not_routable" } } };
    mockedEnsureAuthProfileStore.mockReturnValue(disk);

    const automatic = mediaRun();
    const result = await runWithImageModelFallback({
      cfg: mediaCfg(),
      agentDir: "/agent",
      kind: "pdf-reading",
      run: automatic,
    });
    expect(automatic.mock.calls.map(([provider]) => provider)).toEqual(["google"]);
    expect(result.attempts[0]).toMatchObject({
      provider: "anthropic",
      error: expect.stringContaining("only when it is picked"),
    });
    expect(result.attempts[0]?.dispatched).toBeUndefined();

    // Allowed by the operator, but the kept-out key bills and was never allowed for reading PDFs (Frank, 2026-11-16):
    // still passed over without a call. A model the call names takes it (the next test).
    const allowed = mediaRun();
    await runWithImageModelFallback({
      cfg: mediaCfg(),
      agentDir: "/agent",
      kind: "pdf-reading",
      onPurpose: (provider) => provider === "anthropic",
      run: allowed,
    });
    expect(allowed.mock.calls.map(([provider]) => provider)).toEqual(["google"]);
  });

  it("treats only the model the call named as chosen on purpose, never the configured fallbacks behind it", async () => {
    const disk = makeDisk();
    disk.accountKindPlaces = { [ANTHROPIC_PROFILE]: { places: { "pdf-reading": "not_routable" } } };
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const seen: Array<{ provider: string; onPurpose: boolean }> = [];
    const run = vi.fn(async (provider: string, _model: string, attempt: { onPurpose: boolean }) => {
      seen.push({ provider, onPurpose: attempt.onPurpose });
      throw new Error("rate limited");
    });

    // The call names Gemini; the configured fallback behind it is Claude, on the key kept out of reading PDFs.
    await expect(
      runWithImageModelFallback({
        cfg: mediaCfg(["anthropic/claude-opus-5-5"]),
        modelOverride: "google/gemini-2.5-flash",
        agentDir: "/agent",
        kind: "pdf-reading",
        run,
      }),
    ).rejects.toThrow();
    expect(seen).toEqual([{ provider: "google", onPurpose: true }]);
  });

  it("leaves the walk as it was without an account store", async () => {
    const run = mediaRun();

    await runWithImageModelFallback({ cfg: mediaCfg(), kind: KIND, run });

    expect(mockedEnsureAuthProfileStore).not.toHaveBeenCalled();
    expect(run.mock.calls.map(([provider]) => provider)).toEqual(["anthropic", "google"]);
  });
});
