import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";

useVitestBundledPlugins(["openai-codex"]);

const paths = vi.hoisted(() => ({ root: "", canonicalDir: "", stateDir: "" }));
const coreAuth = vi.hoisted(() => ({
  loadAuthProfileStore: vi.fn(),
  refreshOAuthProfileWithLock: vi.fn(),
  upsertOAuthAccountProfileVaultBacked: vi.fn(),
}));
const cliProjection = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...coreAuth,
}));
vi.mock("player-one/plugin-sdk/claude-cli", () => cliProjection);
vi.mock("../../runtime/src/canon/paths.js", () => ({
  getCanonicalAuthDir: () => paths.canonicalDir,
  getConfigPath: () => `${paths.stateDir}/1p.json`,
  getStateDir: () => paths.stateDir,
  statePath: (...parts: string[]) => [paths.stateDir, ...parts].join("/"),
}));
// The consumer imports the seam now (chunk 11 moved the module to the
// runtime), so mocking the old plugin path would be INERT.
vi.mock("../../runtime/src/agents/auth-profiles/symlinks.js", () => ({
  ensureAuthProfileSymlinks: vi.fn(),
  isAuthSingleStore: () => true,
}));
vi.mock("../../runtime/src/config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => true),
  SKIP_WRITE: Symbol("skip-write"),
}));
vi.mock("../../runtime/src/config/legacy-config-copy.js", () => ({
  writeConfigAtomicSync: vi.fn(),
}));
// Chunk 11 unit 5 moved the OAuth callbacks into the runtime, and runtime code
// does not go through plugin-sdk seams: it imports canon, the auth-profile
// store and the config writers directly. Every double below is the same double
// as the seam ones above, re-aimed at the module the code now calls -- without
// them the seam doubles are inert and the real writers run against the fixture.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => paths.stateDir,
  resolvePlayerOneConfigPath: () => `${paths.stateDir}/1p.json`,
  resolvePlayerOneCanonicalAuthDir: () => paths.canonicalDir,
}));
vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  provisionCliFromCanonical: cliProjection.provisionCliFromCanonical,
}));
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: vi.fn(async () => true),
}));
vi.mock("../../runtime/src/config/legacy-config-copy.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeLegacyConfigCopySync: vi.fn(),
}));
vi.mock("../../runtime/src/agents/auth-profiles/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertOAuthAccountProfileVaultBacked: coreAuth.upsertOAuthAccountProfileVaultBacked,
}));
vi.mock("../../runtime/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadAuthProfileStore: coreAuth.loadAuthProfileStore,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: vi.fn(),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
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
        oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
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
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "openai-codex" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "http://localhost:1455/auth/callback?code=test-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toMatchObject({ ok: true, profileId: "openai-codex:account-b", outcome: "connected" });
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
