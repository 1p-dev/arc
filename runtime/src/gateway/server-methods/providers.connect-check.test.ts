/**
 * providers.connect asks the provider layer for a provider's own key check by
 * id (agents/providers/connect-checks.ts) and names no provider itself. The
 * provider here is a made-up one ("acme"); which provider runs which check is
 * pinned in connect-checks.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getKnownProvider } from "../../agents/providers/known-providers.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { authProfileKeyUnchecked } from "../../canon/account-key-check.js";
import type { GatewayClient } from "./types.js";

const vault = vi.hoisted(() => ({
  link: vi.fn(async () => ({ ref: { source: "vault", provider: "player-one", id: "item" }, sourceId: "src" })),
  validateAndLink: vi.fn(async (_input: unknown, check: (apiKey: string) => Promise<void>) => {
    await check("acme-plaintext-key"); // secret-scan-ok: test fixture
    return { ref: { source: "vault", provider: "player-one", id: "item" }, sourceId: "src" };
  }),
}));
const providerChecks = vi.hoisted(() => ({
  acme: vi.fn(async (_params: { apiKey: string; baseUrl?: string }) => {}),
  askedFor: [] as string[],
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileWithLock: vi.fn(async () => ({ profiles: {} })),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  linkProviderVaultCredential: vault.link,
  validateAndLinkProviderVaultCredential: vault.validateAndLink, // secret-scan-ok: a function name
}));
vi.mock("../../agents/providers/connect-checks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/connect-checks.js")>()),
  providerCredentialCheck: (providerId: string) => {
    providerChecks.askedFor.push(providerId);
    return providerId === "acme" || providerId === "moonshot" ? providerChecks.acme : undefined;
  },
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { upsertAuthProfileWithLock } = await import("../../agents/auth-profiles.js");
const { providersHandlers } = await import("./providers.js");

/** Whether the account just stored says that its key was linked without a check. */
function storedAsUnchecked(): boolean {
  return authProfileKeyUnchecked(vi.mocked(upsertAuthProfileWithLock).mock.calls.at(-1)?.[0].credential);
}

const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as GatewayClient;

async function connect(provider: Record<string, unknown>) {
  const respond = vi.fn();
  await providersHandlers["providers.connect"]({
    params: { provider, credentialRef: { source: "vault", provider: "player-one", id: "captured-item" } },
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "1", method: "providers.connect" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { message?: string }?];
}

describe("providers.connect runs a provider's own key check, asked by provider id", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-connect-check-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    vi.clearAllMocks();
    providerChecks.askedFor.length = 0;
  });
  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("proves the key with the provider's check, at the connection's base URL, before linking it", async () => {
    const result = await connect({
      id: "acme",
      type: "openai",
      enabled: true,
      baseUrl: "https://acme.example/v1",
    });

    expect(result[0]).toBe(true);
    expect(vault.validateAndLink).toHaveBeenCalledTimes(1);
    expect(vault.link).not.toHaveBeenCalled();
    expect(providerChecks.acme).toHaveBeenCalledWith({
      apiKey: "acme-plaintext-key", // secret-scan-ok: test fixture
      baseUrl: "https://acme.example/v1",
    });
    expect(storedAsUnchecked()).toBe(false);
  });

  it("asks by the normalised id, and proves a key at the provider's own endpoint when the write names none", async () => {
    const result = await connect({ id: "Moonshot", type: "openai_compat", enabled: true });

    expect(result[0]).toBe(true);
    expect(providerChecks.askedFor).toEqual(["moonshot"]);
    expect(providerChecks.acme).toHaveBeenCalledWith({
      apiKey: "acme-plaintext-key", // secret-scan-ok: test fixture
      baseUrl: getKnownProvider("moonshot")?.baseUrl,
    });
    expect(getKnownProvider("moonshot")?.baseUrl).toMatch(/^https:\/\//);
  });

  it("links a key as it is for a provider that runs no check", async () => {
    const result = await connect({ id: "openai", type: "openai", enabled: true });

    expect(result[0]).toBe(true);
    expect(vault.link).toHaveBeenCalledTimes(1);
    expect(vault.validateAndLink).not.toHaveBeenCalled();
    expect(providerChecks.acme).not.toHaveBeenCalled();
    expect(storedAsUnchecked()).toBe(true);
  });
});
