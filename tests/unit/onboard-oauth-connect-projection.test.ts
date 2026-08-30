import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

const paths = vi.hoisted(() => ({ root: "", canonicalDir: "", stateDir: "" }));
const coreAuth = vi.hoisted(() => ({
  loadAuthProfileStore: vi.fn(),
  refreshOAuthProfileWithLock: vi.fn(),
  upsertOAuthAccountProfileVaultBacked: vi.fn(),
}));
const cliProjection = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));

vi.mock("easy/plugin-sdk/provider-auth", () => coreAuth);
vi.mock("easy/plugin-sdk/claude-cli", () => cliProjection);
vi.mock("easy/plugin-sdk/easy-paths", () => ({
  getCanonicalAuthDir: () => paths.canonicalDir,
  getConfigPath: () => `${paths.stateDir}/openclaw.json`,
  getStateDir: () => paths.stateDir,
  statePath: (...parts: string[]) => [paths.stateDir, ...parts].join("/"),
}));
// The consumer imports the seam now (chunk 11 moved the module to the
// gateway), so mocking the old plugin path would be INERT.
vi.mock("easy/plugin-sdk/easy-agent-provisioning", () => ({
  ensureAuthProfileSymlinks: vi.fn(),
  isAuthSingleStore: () => true,
}));
vi.mock("easy/plugin-sdk/easy-config", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => true),
  SKIP_WRITE: Symbol("skip-write"),
  writeConfigAtomicSync: vi.fn(),
}));
// Chunk 11 unit 5 moved the OAuth callbacks into the gateway, and gateway code
// does not go through plugin-sdk seams: it imports canon, the auth-profile
// store and the config writers directly. Every double below is the same double
// as the seam ones above, re-aimed at the module the code now calls -- without
// them the seam doubles are inert and the real writers run against the fixture.
vi.mock("../../easyclaw/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveEasyStateDir: () => paths.stateDir,
  resolveEasyConfigPath: () => `${paths.stateDir}/openclaw.json`,
  resolveEasyCanonicalAuthDir: () => paths.canonicalDir,
}));
vi.mock("../../easyclaw/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  provisionCliFromCanonical: cliProjection.provisionCliFromCanonical,
}));
vi.mock("../../easyclaw/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: vi.fn(async () => true),
}));
vi.mock("../../easyclaw/src/config/legacy-config-copy.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeLegacyConfigCopySync: vi.fn(),
}));
vi.mock("../../easyclaw/src/agents/auth-profiles/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertOAuthAccountProfileVaultBacked: coreAuth.upsertOAuthAccountProfileVaultBacked,
}));
vi.mock("../../easyclaw/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadAuthProfileStore: coreAuth.loadAuthProfileStore,
}));
vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  withLoopbackGateway: vi.fn(),
}));

describe("OpenAI OAuth connect CLI projection", () => {
  // `ReturnType<typeof vi.spyOn>` drops the generics and resolves to the
  // constraint, which no concrete spy satisfies; name the spied function.
  let killSpy: MockInstance<typeof process.kill>;

  beforeEach(() => {
    vi.clearAllMocks();
    paths.root = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-oauth-connect-"));
    paths.stateDir = path.join(paths.root, "state");
    paths.canonicalDir = path.join(paths.root, "canonical");
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.mkdirSync(paths.canonicalDir, { recursive: true });
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    cliProjection.provisionCliFromCanonical.mockReturnValue({
      provisioned: false,
      reason: "profile_not_selected",
    });
    coreAuth.upsertOAuthAccountProfileVaultBacked.mockResolvedValue({
      profileId: "openai-codex:account-b",
      credential: {
        type: "oauth",
        provider: "openai-codex",
        expires: Date.now() + 60_000,
        oauthRef: { source: "vault", provider: "easy", id: "oauth-item" },
      },
      store: { version: 1, profiles: {} },
    });
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.unstubAllGlobals();
    fs.rmSync(paths.root, { recursive: true, force: true });
  });

  it("passes a named connected profile as an exact projection guard", async () => {
    const freshStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "account-a-access",
          refresh: "account-a-refresh",
          expires: Date.now() + 60_000,
        },
        "openai-codex:account-b": {
          type: "oauth",
          provider: "openai-codex",
          access: "account-b-access",
          refresh: "account-b-refresh",
          expires: Date.now() + 60_000,
        },
      },
    };
    coreAuth.loadAuthProfileStore.mockReturnValue(freshStore);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "account-b-access", // secret-scan-ok: test fixture
          refresh_token: "account-b-refresh", // secret-scan-ok: test fixture
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { handleOnboardOAuthCallback } = await import(
      "../../easyclaw/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../easyclaw/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "openai-codex" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "http://localhost:1455/auth/callback?code=test-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true, profileId: "openai-codex:account-b" });
    expect(coreAuth.upsertOAuthAccountProfileVaultBacked).toHaveBeenCalledWith({
      preferredProfileId: "openai-codex:default",
      credential: /* secret-scan-ok: synthetic fixture values */ expect.objectContaining({
        type: "oauth",
        provider: "openai-codex",
        access: "account-b-access",
        refresh: "account-b-refresh",
      }),
      account: undefined,
      agentDir: paths.canonicalDir,
    });
    expect(coreAuth.loadAuthProfileStore).toHaveBeenCalledWith({
      mode: "canonical-no-external-sync",
    });
    expect(cliProjection.provisionCliFromCanonical).toHaveBeenCalledWith("codex", {
      store: freshStore,
      onlyIfProfileId: "openai-codex:account-b",
    });
    expect(cliProjection.provisionCliFromCanonical.mock.invocationCallOrder[0]).toBeLessThan(
      killSpy.mock.invocationCallOrder[0],
    );
  });
});
