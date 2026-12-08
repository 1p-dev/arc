/**
 * `models auth paste-token` and `models auth add` take no token for Player One Trial (T-1207, review P3 of #1032): its
 * accounts come only from its own service. Both refuse before the token prompt and before anything is written, while
 * another provider still takes a pasted token. Unit tests mount no bundled extensions, so the manifest's answer is
 * stood in for here, as in gateway/server-methods/providers.managed-accounts.test.ts. Harness after auth.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderPlugin } from "../../plugins/types.js";
import type { RuntimeEnv } from "../../runtime.js";

const mocks = vi.hoisted(() => ({
  clackCancel: vi.fn(),
  clackConfirm: vi.fn(),
  clackIsCancel: vi.fn((value: unknown) => value === Symbol.for("clack:cancel")),
  clackSelect: vi.fn(),
  clackText: vi.fn(),
  resolveDefaultAgentId: vi.fn(),
  resolveAgentDir: vi.fn(),
  resolveAgentWorkspaceDir: vi.fn(),
  resolveDefaultAgentWorkspaceDir: vi.fn(),
  upsertAuthProfileVaultBacked: vi.fn(),
  storeProviderAuthProfile: vi.fn(),
  resolvePluginProviders: vi.fn(),
  createClackPrompter: vi.fn(),
  loadValidConfigOrThrow: vi.fn(),
  updateConfig: vi.fn(),
  logConfigUpdated: vi.fn(),
}));

vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileVaultBacked: mocks.upsertAuthProfileVaultBacked,
}));

vi.mock("../../plugins/provider-auth-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-auth-helpers.js")>()),
  storeProviderAuthProfile: mocks.storeProviderAuthProfile,
}));

vi.mock("@clack/prompts", () => ({
  cancel: mocks.clackCancel,
  confirm: mocks.clackConfirm,
  isCancel: mocks.clackIsCancel,
  select: mocks.clackSelect,
  text: mocks.clackText,
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveDefaultAgentId: mocks.resolveDefaultAgentId,
  resolveAgentDir: mocks.resolveAgentDir,
  resolveAgentWorkspaceDir: mocks.resolveAgentWorkspaceDir,
}));

vi.mock("../../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/workspace.js")>()),
  resolveDefaultAgentWorkspaceDir: mocks.resolveDefaultAgentWorkspaceDir,
}));

vi.mock("../../plugins/providers.runtime.js", () => ({
  resolvePluginProviders: mocks.resolvePluginProviders,
}));

vi.mock("../../wizard/clack-prompter.js", () => ({
  createClackPrompter: mocks.createClackPrompter,
}));

vi.mock("./shared.js", async (importActual) => ({
  ...(await importActual<typeof import("./shared.js")>()),
  loadValidConfigOrThrow: mocks.loadValidConfigOrThrow,
  updateConfig: mocks.updateConfig,
}));

vi.mock("../../config/logging.js", () => ({
  logConfigUpdated: mocks.logConfigUpdated,
}));

const { modelsAuthAddCommand, modelsAuthPasteTokenCommand } = await import("./auth.js");

const MANAGED = /managed for you: its accounts come only from its own service/;

function createRuntime(): RuntimeEnv {
  return { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
}

/** A provider plugin offering a token method, so `models auth add` lists it. */
function tokenProvider(id: string): ProviderPlugin {
  return {
    id,
    label: id,
    auth: [{ id: "setup-token", label: "Setup token", kind: "token", run: vi.fn() }],
  } as unknown as ProviderPlugin;
}

function expectNothingWritten() {
  expect(mocks.upsertAuthProfileVaultBacked).not.toHaveBeenCalled();
  expect(mocks.storeProviderAuthProfile).not.toHaveBeenCalled();
  expect(mocks.updateConfig).not.toHaveBeenCalled();
}

describe("models auth: a managed provider takes no token by hand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clackSelect.mockReset();
    mocks.clackText.mockReset();
    mocks.clackConfirm.mockReset();
    mocks.upsertAuthProfileVaultBacked.mockImplementation(
      async ({ credential }: { credential: unknown }) => credential,
    );
    mocks.resolveDefaultAgentId.mockReturnValue("main");
    mocks.resolveAgentDir.mockReturnValue("/tmp/player-one/agents/main");
    mocks.resolveAgentWorkspaceDir.mockReturnValue("/tmp/player-one/workspace");
    mocks.resolveDefaultAgentWorkspaceDir.mockReturnValue("/tmp/player-one/workspace");
    mocks.loadValidConfigOrThrow.mockResolvedValue({});
    mocks.updateConfig.mockImplementation(async (mutator: (cfg: object) => object) => mutator({}));
    mocks.resolvePluginProviders.mockReturnValue([tokenProvider("player-one-trial"), tokenProvider("moonshot")]);
  });

  it("paste-token refuses Player One Trial, in any case, before the token prompt", async () => {
    for (const provider of ["player-one-trial", " Player-One-Trial "]) {
      await expect(modelsAuthPasteTokenCommand({ provider }, createRuntime()), provider).rejects.toThrow(MANAGED);
    }
    expect(mocks.clackText).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("paste-token still writes another provider's token", async () => {
    mocks.clackText.mockResolvedValue("tok-fake"); // secret-scan-ok: fake
    await modelsAuthPasteTokenCommand({ provider: "openai" }, createRuntime());
    expect(mocks.upsertAuthProfileVaultBacked).toHaveBeenCalledWith({
      profileId: "openai:manual",
      credential: { type: "token", provider: "openai", token: "tok-fake" }, // secret-scan-ok: fake
      agentDir: "/tmp/player-one/agents/main",
    });
  });

  it("add refuses Player One Trial picked from the list, before its token method is asked", async () => {
    mocks.clackSelect.mockResolvedValueOnce("player-one-trial");
    await expect(modelsAuthAddCommand({}, createRuntime())).rejects.toThrow(MANAGED);
    expect(mocks.clackSelect).toHaveBeenCalledTimes(1);
    expect(mocks.clackText).not.toHaveBeenCalled();
    expect(mocks.clackConfirm).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("add refuses Player One Trial typed as a custom provider id, before the profile or token prompt", async () => {
    mocks.clackSelect.mockResolvedValueOnce("custom");
    mocks.clackText.mockResolvedValueOnce("player-one-trial");
    await expect(modelsAuthAddCommand({}, createRuntime())).rejects.toThrow(MANAGED);
    expect(mocks.clackText).toHaveBeenCalledTimes(1);
    expect(mocks.clackConfirm).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("add still takes a pasted token for another custom provider", async () => {
    mocks.clackSelect.mockResolvedValueOnce("custom");
    mocks.clackText
      .mockResolvedValueOnce("my-provider")
      .mockResolvedValueOnce("my-provider:manual")
      .mockResolvedValueOnce("tok-fake"); // secret-scan-ok: fake
    mocks.clackConfirm.mockResolvedValueOnce(false);
    await modelsAuthAddCommand({}, createRuntime());
    expect(mocks.upsertAuthProfileVaultBacked).toHaveBeenCalledTimes(1);
    expect(mocks.upsertAuthProfileVaultBacked.mock.calls[0]?.[0]).toMatchObject({
      profileId: "my-provider:manual",
      credential: { type: "token", provider: "my-provider" },
    });
  });
});
