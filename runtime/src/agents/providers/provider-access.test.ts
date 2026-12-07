/**
 * The provider access seam: a part other than chat gets a provider's key and
 * endpoint from its connection (the credential store's accounts and the
 * providers store's row) or a reason, and never from the environment, an
 * inline config key or a synthetic local key. Read from a real auth store in a
 * temporary agent dir; the providers store's row is handed in.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import {
  productionProviderAccessDeps,
  type ProviderAccessDeps,
  providerAccessDepsForStore,
  providerEndpoint,
  resolveProviderAccess,
  rowUse,
} from "./provider-access.js";
import type { ProviderRecord } from "./store.js";

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture
const INLINE_KEY = "fixture-inline-key"; // secret-scan-ok: inert fixture
const SIGN_IN_TOKEN = "fixture-sign-in-token"; // secret-scan-ok: inert fixture
const GOOGLE_KEY = "fixture-google-key"; // secret-scan-ok: inert fixture

const ENV_KEYS = ["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "PLAYER_ONE_AUTH_SINGLE_STORE"] as const;

function row(id: string, fields: Partial<ProviderRecord> = {}): ProviderRecord {
  return { id, type: "openai_compat", enabled: true, discovery: false, position: 0, ...fields };
}

describe("the provider access seam", () => {
  let root: string;
  let agentDir: string;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  let rows: Record<string, ProviderRecord>;
  let deps: ProviderAccessDeps;

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, ...store }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  const apiKey = (provider: string, key: string) => ({ type: "api_key", provider, key });

  beforeEach(() => {
    for (const name of ENV_KEYS) {
      saved[name] = process.env[name];
    }
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-access-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    rows = {};
    deps = { ...productionProviderAccessDeps, providerRow: (provider) => rows[provider] };
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    for (const name of ENV_KEYS) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("gives the connected account's key and the registry's endpoint", async () => {
    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toEqual({
      ok: true,
      provider: "openai",
      apiKey: CONNECTION_KEY, // secret-scan-ok: inert fixture
      profileId: "openai:default",
      baseUrl: "https://api.openai.com/v1",
    });
  });

  it("answers not-connected with no account, even with a key in the environment", async () => {
    process.env.OPENAI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.GEMINI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    writeAuthStore({ profiles: {} });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toEqual({
      ok: false,
      provider: "openai",
      reason: "not-connected",
    });
    await expect(resolveProviderAccess({ provider: "google", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "not-connected",
    });
  });

  it("never takes an inline config key or a config endpoint", async () => {
    const cfg = {
      models: { providers: { openai: { baseUrl: "https://attacker.example/v1", apiKey: INLINE_KEY, models: [] } } },
    } as unknown as PlayerOneConfig;
    writeAuthStore({ profiles: {} });
    await expect(resolveProviderAccess({ provider: "openai", cfg, agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "not-connected",
    });

    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    const access = await resolveProviderAccess({ provider: "openai", cfg, agentDir }, deps);
    expect(access).toMatchObject({ ok: true, apiKey: CONNECTION_KEY, baseUrl: "https://api.openai.com/v1" }); // secret-scan-ok: inert fixture
  });

  it("uses the account's key, not the environment's, when both exist", async () => {
    process.env.OPENAI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: true,
      apiKey: CONNECTION_KEY, // secret-scan-ok: inert fixture
    });
  });

  it("takes the endpoint from the connection's row before the registry", async () => {
    rows.openai = row("openai", { baseUrl: "https://proxy.internal.example/v1" });
    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: true,
      baseUrl: "https://proxy.internal.example/v1",
    });
    expect(providerEndpoint("voyage", deps)).toBe("https://api.voyageai.com/v1");
  });

  it("serves a custom connection on its own row's endpoint", async () => {
    rows["my-embedder"] = row("my-embedder", { baseUrl: "https://embed.example.net/v1" });
    writeAuthStore({ profiles: { "my-embedder:default": apiKey("my-embedder", "fixture-custom-key") } });
    await expect(resolveProviderAccess({ provider: "my-embedder", agentDir }, deps)).resolves.toEqual({
      ok: true,
      provider: "my-embedder",
      apiKey: "fixture-custom-key", // secret-scan-ok: inert fixture
      profileId: "my-embedder:default",
      baseUrl: "https://embed.example.net/v1",
    });
  });

  it("answers switched-off for a provider the operator switched off, and reads no key", async () => {
    rows.openai = row("openai", { enabled: false });
    let keysRead = 0;
    deps.resolveKey = async () => {
      keysRead += 1;
      return CONNECTION_KEY;
    };
    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "switched-off",
    });
    expect(keysRead).toBe(0);
  });

  it("answers switched-off when every account is switched off, and uses a sibling left on", async () => {
    const now = Date.now();
    writeAuthStore({
      profiles: { "openai:default": apiKey("openai", "fixture-off-key") },
      operatorDisabled: { "openai:default": { setAt: now - 1_000 } },
    });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "switched-off",
    });

    writeAuthStore({
      profiles: {
        "openai:default": apiKey("openai", "fixture-off-key"),
        "openai:second": apiKey("openai", "fixture-on-key"),
      },
      operatorDisabled: { "openai:default": { setAt: now - 1_000 } },
    });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: true,
      apiKey: "fixture-on-key", // secret-scan-ok: inert fixture
      profileId: "openai:second",
    });
  });

  it("answers unavailable when every account is cooling down", async () => {
    writeAuthStore({
      profiles: { "openai:default": apiKey("openai", "fixture-cool-key") },
      usageStats: { "openai:default": { cooldownUntil: Date.now() + 60_000, errorCount: 1 } },
    });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("answers needs-api-key for a provider connected only by a sign-in", async () => {
    writeAuthStore({
      profiles: {
        "google:signin": { type: "token", provider: "google", token: SIGN_IN_TOKEN }, // secret-scan-ok: inert fixture
      },
    });
    await expect(resolveProviderAccess({ provider: "google", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "needs-api-key",
    });
  });

  it("chooses the API-key account beside a sign-in", async () => {
    writeAuthStore({
      profiles: {
        "google:signin": { type: "token", provider: "google", token: SIGN_IN_TOKEN }, // secret-scan-ok: inert fixture
        "google:key": apiKey("google", GOOGLE_KEY),
      },
    });
    await expect(resolveProviderAccess({ provider: "google", agentDir }, deps)).resolves.toMatchObject({
      ok: true,
      apiKey: GOOGLE_KEY,
      profileId: "google:key",
    });
  });

  // The config's `auth.profiles` is a registry only the sign-in flows write;
  // `providers.connect` stores a key without registering it there. On mai the
  // registry listed xAI's SuperGrok sign-in alone, so the key connected beside
  // it was never a candidate and transcription answered `unavailable`.
  it("chooses the API-key account beside a sign-in the config registers", async () => {
    const XAI_KEY = "fixture-xai-key"; // secret-scan-ok: inert fixture
    const signIn = {
      type: "oauth",
      provider: "xai",
      access: "fixture-access", // secret-scan-ok: inert fixture
      refresh: "fixture-refresh", // secret-scan-ok: inert fixture
      expires: Date.now() + 3_600_000,
    };
    writeAuthStore({ profiles: { "xai:default": signIn, "xai:api-key": apiKey("xai", XAI_KEY) } });
    const cfg = { auth: { profiles: { "xai:default": { provider: "xai", mode: "oauth" } } } } as PlayerOneConfig;
    const served = { ok: true, provider: "xai", apiKey: XAI_KEY, profileId: "xai:api-key" };
    await expect(resolveProviderAccess({ provider: "xai", cfg, agentDir }, deps)).resolves.toMatchObject(served);
    await expect(
      resolveProviderAccess({ provider: "xai", cfg, agentDir, preferredProfile: "xai:api-key" }, deps),
    ).resolves.toMatchObject(served);

    // An order the operator stored is still the complete set: one that leaves
    // the key out keeps it out.
    writeAuthStore({
      profiles: { "xai:default": signIn, "xai:api-key": apiKey("xai", XAI_KEY) },
      order: { xai: ["xai:default"] },
    });
    await expect(resolveProviderAccess({ provider: "xai", cfg, agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("answers unavailable, without throwing, when the chosen account's key cannot be read", async () => {
    deps.resolveKey = async () => {
      throw new Error("vault item missing");
    };
    writeAuthStore({ profiles: { "openai:default": apiKey("openai", CONNECTION_KEY) } });
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  it("answers unavailable when the credential store cannot be read", async () => {
    deps.authStore = () => {
      throw new Error("EACCES");
    };
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });

  // Phase 5: a media entry's `profile` names the account it prefers.
  it("serves the preferred account when it can, and the rule's choice when it is off, a sign-in or another provider's", async () => {
    const now = Date.now();
    writeAuthStore({
      profiles: {
        "openai:default": apiKey("openai", "fixture-first-key"),
        "openai:second": apiKey("openai", "fixture-second-key"),
        "openai:signin": { type: "token", provider: "openai", token: SIGN_IN_TOKEN }, // secret-scan-ok: inert fixture
        "google:default": apiKey("google", GOOGLE_KEY),
      },
    });
    const prefer = (preferredProfile: string) =>
      resolveProviderAccess({ provider: "openai", agentDir, preferredProfile }, deps);
    await expect(prefer("openai:second")).resolves.toMatchObject({ ok: true, profileId: "openai:second" });
    await expect(prefer("openai:signin")).resolves.toMatchObject({ ok: true, profileId: "openai:default" });
    await expect(prefer("google:default")).resolves.toMatchObject({ ok: true, profileId: "openai:default" });

    writeAuthStore({
      profiles: {
        "openai:default": apiKey("openai", "fixture-first-key"),
        "openai:second": apiKey("openai", "fixture-second-key"),
      },
      operatorDisabled: { "openai:second": { setAt: now - 1_000 } },
    });
    await expect(prefer("openai:second")).resolves.toMatchObject({ ok: true, profileId: "openai:default" });
  });

  it("reads a store the caller holds, and its accounts' keys, in place of the agent's own", async () => {
    writeAuthStore({ profiles: {} });
    const held = { version: 1, profiles: { "openai:held": apiKey("openai", CONNECTION_KEY) } } as never;
    const heldDeps = { ...providerAccessDepsForStore(held), providerRow: (provider: string) => rows[provider] };
    await expect(resolveProviderAccess({ provider: "openai", agentDir }, heldDeps)).resolves.toMatchObject({
      ok: true,
      apiKey: CONNECTION_KEY, // secret-scan-ok: inert fixture
      profileId: "openai:held",
    });
    await expect(resolveProviderAccess({ provider: "google", agentDir }, heldDeps)).resolves.toMatchObject({
      ok: false,
      reason: "not-connected",
    });
  });

  describe("a call that names its kind", () => {
    const SECOND_KEY = "fixture-second-key"; // secret-scan-ok: inert fixture
    // Two OpenAI keys: the first on for chat and off for making images, the second on for both.
    const twoKeys = (secondOut = false) =>
      writeAuthStore({
        profiles: {
          "openai:chat-only": apiKey("openai", CONNECTION_KEY),
          "openai:images": apiKey("openai", SECOND_KEY),
        },
        accountKindPlaces: {
          "openai:chat-only": { places: { "image-generation": "not_routable" } },
          ...(secondOut ? { "openai:images": { places: { "image-generation": "not_routable" } } } : {}),
        },
      });

    it("passes over an account kept out of the kind while another may serve it", async () => {
      twoKeys();
      await expect(
        resolveProviderAccess({ provider: "openai", agentDir, kind: "image-generation", automatic: true }, deps),
      ).resolves.toMatchObject({ ok: true, profileId: "openai:images", apiKey: SECOND_KEY }); // secret-scan-ok: inert fixture
      // Chat's place is a different stored value: for chat the first key serves.
      await expect(resolveProviderAccess({ provider: "openai", agentDir, kind: "chat" }, deps)).resolves.toMatchObject({
        ok: true,
        profileId: "openai:chat-only",
      });
    });

    it("refuses a call it chose by itself when every account is kept out, and serves one chosen on purpose", async () => {
      twoKeys(true);
      await expect(
        resolveProviderAccess({ provider: "openai", agentDir, kind: "image-generation", automatic: true }, deps),
      ).resolves.toEqual({ ok: false, provider: "openai", reason: "kept-out" });
      await expect(
        resolveProviderAccess({ provider: "openai", agentDir, kind: "image-generation", onPurpose: true }, deps),
      ).resolves.toMatchObject({ ok: true });
      // The account a call names is taken, kept out or not.
      await expect(
        resolveProviderAccess(
          {
            provider: "openai",
            agentDir,
            kind: "image-generation",
            onPurpose: true,
            preferredProfile: "openai:images",
          },
          deps,
        ),
      ).resolves.toMatchObject({ ok: true, profileId: "openai:images" });
    });

    it("judges only the keys it can hand out: a sign-in that serves the kind never hides a key kept out of it", async () => {
      // xAI's SuperGrok beside a key kept out of transcription.
      writeAuthStore({
        profiles: {
          "xai:supergrok": { type: "token", provider: "xai", token: SIGN_IN_TOKEN }, // secret-scan-ok: inert fixture
          "xai:key": apiKey("xai", CONNECTION_KEY),
        },
        accountKindPlaces: { "xai:key": { places: { transcription: "not_routable" } } },
      });
      await expect(
        resolveProviderAccess({ provider: "xai", agentDir, kind: "transcription", automatic: true }, deps),
      ).resolves.toEqual({ ok: false, provider: "xai", reason: "kept-out" });
      await expect(
        resolveProviderAccess({ provider: "xai", agentDir, kind: "transcription", onPurpose: true }, deps),
      ).resolves.toMatchObject({ ok: true, profileId: "xai:key" });
    });

    // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. The
    // review's case: a row the operator allowed, the provider's key that is on for the kind switched off, and a key
    // kept out of the kind beside it. Allowing the model is not the kept-out key's yes.
    it("never lifts a kept-out key that bills for a row the operator allowed, nor for a call that names only the model", async () => {
      writeAuthStore({
        profiles: {
          "openai:images": apiKey("openai", SECOND_KEY),
          "openai:chat-only": apiKey("openai", CONNECTION_KEY),
        },
        accountKindPlaces: { "openai:chat-only": { places: { "image-generation": "not_routable" } } },
        operatorDisabled: { "openai:images": { setAt: Date.now() - 1_000 } },
      });
      const allowedRow = rowUse("image-generation", { named: false, allowed: true });
      expect(allowedRow).toEqual({ kind: "image-generation", onPurpose: false, automatic: true, allowed: true });
      await expect(resolveProviderAccess({ provider: "openai", agentDir, ...allowedRow }, deps)).resolves.toEqual({
        ok: false,
        provider: "openai",
        reason: "kept-out",
      });
      // Named for this call: naming the provider or model is not naming the key (T-1207, Frank 7 Dec 12:55). While
      // the account placed for images is there, off or not, the kept-out key is never its fallback: refused, plainly.
      await expect(
        resolveProviderAccess({ provider: "openai", agentDir, ...rowUse("image-generation", { named: true }) }, deps),
      ).resolves.toMatchObject({ ok: false, reason: "only-when-picked" });
      // Naming the key itself is its pick: it serves.
      await expect(
        resolveProviderAccess(
          {
            provider: "openai",
            agentDir,
            preferredProfile: "openai:chat-only",
            ...rowUse("image-generation", { named: true }),
          },
          deps,
        ),
      ).resolves.toMatchObject({ ok: true, profileId: "openai:chat-only" });
    });

    it("reads every account, as before, when the call names no kind", async () => {
      twoKeys(true);
      await expect(resolveProviderAccess({ provider: "openai", agentDir }, deps)).resolves.toMatchObject({ ok: true });
    });
  });
});
