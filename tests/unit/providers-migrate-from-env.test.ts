import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../easyclaw/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../easyclaw/src/gateway/server-methods-list.js";

/**
 * U2 pins for the onboard-auth cut: the env->store credential migration behind
 * `providers.migrateFromEnv`. Against the PLUGIN implementation, green where it
 * sits.
 *
 * This handler had NO test of its own, and it is the one path in the chunk that
 * MOVES A CREDENTIAL. The contract that matters is not the happy path but the
 * refusals and the ordering:
 *
 *   - it never overwrites a profile the operator may have set more recently;
 *   - the credential lands FIRST and the config cleanup is best-effort second,
 *     so a failed cleanup cannot lose a key;
 *   - `bakedEnvRemains` is how an operator learns a live env value survived,
 *     which is inert (auth-profiles wins at dispatch) but must still be said.
 *
 * It writes through `providers.connect` over loopback -- the same locked,
 * credential-gated path the Settings card uses -- so nothing here writes a
 * credential in a new place, which is the frozen contract for this chunk.
 */

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let connectResult: Record<string, unknown> = { profileId: "openai:default" };
let connectThrows: Error | null = null;
let onboardProviders: Array<{ provider: string; source: string }> = [];

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (connectThrows) throw connectThrows;
        return connectResult;
      },
    }),
}));

vi.mock("easy/plugin-sdk/easy-onboard-status", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkOnboardStatus: () => ({ providers: onboardProviders }),
}));

const { handleMigrateProviderFromEnv } = await import("../../plugin/src/onboard-auth.js");

const METHOD = "providers.migrateFromEnv";

let tmpDir: string;
let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function makeLog() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

function writeConfig(body: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(body, null, 2)}\n`, "utf-8");
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-migrate-"));
  stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  configPath = path.join(stateDir, "openclaw.json");
  writeConfig({});
  requests.length = 0;
  connectResult = { profileId: "openai:default" };
  connectThrows = null;
  onboardProviders = [];
  for (const key of [
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_AGENT_FILES",
    "OPENAI_API_KEY",
    "HOME",
    "USERPROFILE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_AGENT_FILES = "off";
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.OPENAI_API_KEY;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("handleMigrateProviderFromEnv refusals", () => {
  it("requires a provider", async () => {
    await expect(
      handleMigrateProviderFromEnv({ provider: "  ", stateDir, log: makeLog() }),
    ).resolves.toEqual({ ok: false, error: "provider is required" });
    expect(requests).toEqual([]);
  });

  it("refuses a provider with no known env-var credential, and names it", async () => {
    const result = await handleMigrateProviderFromEnv({
      provider: "not-a-provider",
      stateDir,
      log: makeLog(),
    });
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain("not-a-provider");
    expect(requests).toEqual([]);
  });

  it("does nothing when there is neither a stored profile nor an env value", async () => {
    await expect(
      handleMigrateProviderFromEnv({ provider: "openai", stateDir, log: makeLog() }),
    ).resolves.toEqual({
      ok: true,
      migrated: false,
      provider: "openai",
      configEnvRemoved: false,
      bakedEnvRemains: false,
    });
    expect(requests).toEqual([]);
  });

  it("NEVER overwrites a provider that already has a stored profile", async () => {
    // The operator may have connected it more recently than the env var. This
    // is the refusal that makes the whole operation safe to retry.
    onboardProviders = [{ provider: "openai", source: "profile" }];
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({ ok: true, migrated: false, profileId: "openai:default" });
    expect(requests.map((r) => r.method)).not.toContain("providers.connect");
  });
});

describe("handleMigrateProviderFromEnv stores through providers.connect", () => {
  it("sends the key on the gateway's own connect path, not to a new writer", async () => {
    // The frozen contract for this chunk: nothing writes a credential in a new
    // place. The migration reuses `providers.connect`, which is the locked,
    // credential-gated path the Settings card uses.
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });

    expect(result).toMatchObject({ ok: true, migrated: true, profileId: "openai:default" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("providers.connect");
    expect(requests[0]!.params).toMatchObject({
      provider: { id: "openai", type: "openai" },
      apiKey: "sk-live-not-a-real-key",
    });
  });

  it("reports the failure and writes no config when the connect call fails", async () => {
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    connectThrows = new Error("vault unavailable");
    const before = fs.readFileSync(configPath, "utf-8");

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toEqual({ ok: false, error: "vault unavailable" });
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("removes the env.vars entry after storing, and drops an emptied env block", async () => {
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    writeConfig({ env: { vars: { OPENAI_API_KEY: "sk-live-not-a-real-key" } } });

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({ ok: true, migrated: true, configEnvRemoved: true });

    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    // The whole `env` block goes when its last var does -- an empty one is not
    // schema-valid decoration, it is noise in the operator's file.
    expect(config.env).toBeUndefined();
  });

  it("says bakedEnvRemains when a live env value could not be removed from config", async () => {
    // Nothing in config to delete, but the value is live: it is baked into the
    // container or unit env, survives reboots, and the store credential
    // overrides it. Inert, and the operator is told anyway.
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({
      ok: true,
      migrated: true,
      configEnvRemoved: false,
      bakedEnvRemains: true,
    });
  });
});

describe("the providers.migrateFromEnv RPC contract", () => {
  it("authorizes exactly as it does today: WRITE, denied to a read-only client", () => {
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.write"])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.admin"])).toEqual({ allowed: true });
  });

  it("is UNclassified and UNadvertised today, which is what the cut changes", () => {
    // Same ratchet as `onboard.status`: the WRITE default comes from the
    // AUTHORIZER, so the resolver has no answer while the method is
    // plugin-registered. Making it a core handler must flip both, and must add
    // the name to the hello frame -- `listGatewayMethods()` is not
    // `coreGatewayHandlers`, so a moved method drops out of `features.methods`
    // unless it is named there.
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBeUndefined();
    expect(isGatewayMethodClassified(METHOD)).toBe(false);
    expect(listGatewayMethods()).not.toContain(METHOD);
  });
});
