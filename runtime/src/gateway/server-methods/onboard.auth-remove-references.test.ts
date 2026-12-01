// onboard.auth.remove of a provider's last account disconnects it, so it checks what still names the provider first
// (T-763d03a052cd): with anything left it removes nothing and answers the list; one of several accounts, or an
// acknowledged list, is removed as before.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const remove = vi.hoisted(() => ({ handleOnboardAuthRemove: vi.fn(async () => ({ ok: true as const })) }));
const refs = vi.hoisted(() => ({
  lastAccountProvider: vi.fn((_profileId: string): string | undefined => undefined),
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
}));

vi.mock("../../agents/auth-profiles/auth-remove.js", () => remove);
vi.mock("./disconnect-references.js", () => refs);

const { onboardHandlers } = await import("./onboard.js");

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

async function removeAccount(params: Record<string, unknown>, client: GatewayClient | null = null) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, unknown?];
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-auth-remove-"));
  setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
  remove.handleOnboardAuthRemove.mockClear();
  refs.lastAccountProvider.mockReset().mockReturnValue(undefined);
  refs.disconnectGate.mockReset().mockResolvedValue({ go: true });
});

afterEach(() => {
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("onboard.auth.remove and the disconnect check", () => {
  it("removes one of several accounts with no check", async () => {
    const [ok] = await removeAccount({ profileId: "anthropic:a" });
    expect(ok).toBe(true);
    expect(refs.disconnectGate).not.toHaveBeenCalled();
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("removes nothing from a provider's last account while things still name it, and answers the list", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const payload = { error: "references_left", message: "2 chats still name cliproxy.", check: { fingerprint: "fp" } };
    refs.disconnectGate.mockResolvedValueOnce({ go: false, payload });
    const [ok, body] = await removeAccount({ profileId: "cliproxy:default" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", undefined);
    expect(ok).toBe(false);
    expect(body).toEqual(payload);
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
  });

  it("removes it once the list is acknowledged", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const [ok] = await removeAccount({ profileId: "cliproxy:default", acknowledgeReferences: "fp" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", "fp");
    expect(ok).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("removes the router's provider row too when the operator removes its last account, leaving no empty cliproxy:config row", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-1" } },
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue("cliproxy");

    // Non-operator caller cannot remove a linked router's last account and row.
    const [nonOpOk, , nonOpErr] = await removeAccount(
      { profileId: "cliproxy:default", acknowledgeReferences: "fp" },
      null,
    );
    expect(nonOpOk).toBe(false);
    expect((nonOpErr as { message?: string })?.message).toMatch(/operator-only/i);
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
    expect(getProvider("cliproxy")).toBeDefined();

    // Authoritative operator removing the router's last account deletes the providers.db row too.
    const [opOk] = await removeAccount(
      { profileId: "cliproxy:default", acknowledgeReferences: "fp" },
      makeOperatorClient(),
    );
    expect(opOk).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
    expect(getProvider("cliproxy")).toBeUndefined();
  });

  it("keeps the router's provider row when another account remains on the router", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue(undefined);
    const [ok] = await removeAccount({ profileId: "cliproxy:work" }, makeOperatorClient());
    expect(ok).toBe(true);
    expect(getProvider("cliproxy")).toBeDefined();
  });
});
