import { afterEach, describe, expect, it, vi } from "vitest";

// The incident this suite exists for: a tenant keyring.json carrying an ACL
// (mode 0640) made getVaultService() reject at plugin boot. The rejection sat
// in an unobserved field, Node raised unhandledRejection, and the WHOLE
// runtime crash-looped (v0.3.170, 2026-08-23). Permission problems now load
// anyway (see key-provider), but the class remains — a corrupt keyring, a
// missing key, an unlock failure all still reject here. A broken vault must
// cost vault, never the runtime: boot survives, the failure lands ONCE as an
// ERROR carrying the reason, and secure use fails closed.
const KEYRING_ERROR =
  "Unsupported vault key file format: /data/state/vault-keys/keyring.json " +
  "(fix the file, then restart; secure use fails closed until then)";

const getVaultService = vi.hoisted(() => vi.fn());

// Re-aimed by the move (series 17B-c). The subject imported `getVaultService`
// from `player-one/plugin-sdk/vault` while it was plugin code; as a runtime module it
// imports `./runtime.js` directly, so a double on the seam is inert and the
// real vault runtime runs -- which is how three of these four cases started
// failing rather than exercising a rejecting service.
vi.mock("./runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime.js")>()),
  getVaultService,
}));

import {
  resetVaultBrokerControlForTests,
  startVaultBrokerControl,
  VaultBrokerControlClient,
} from "./broker-control.js";

afterEach(() => {
  resetVaultBrokerControlForTests();
  vi.restoreAllMocks();
});

describe("vault broker control when the vault service cannot initialise", () => {
  it("startVaultBrokerControl survives a rejecting service and logs an ERROR with the reason (no unhandled rejection)", async () => {
    getVaultService.mockRejectedValue(new Error(KEYRING_ERROR));
    const error = vi.fn();
    const warn = vi.fn();
    const connect = vi.fn(() => {
      throw new Error("must not reach the socket when the service is dead");
    });

    // Without the constructor's rejection observer this line alone was fatal:
    // vitest fails the test on the leaked unhandled rejection, exactly as the
    // runtime process died in production.
    startVaultBrokerControl({ platform: "linux", logger: { error, warn }, connect });

    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledTimes(1);
    });
    // ERROR level, not warn: a runtime running with its vault dead must not
    // read like routine noise.
    expect(warn).not.toHaveBeenCalled();
    const message = String(error.mock.calls[0][0]);
    expect(message).toContain("player-one-vault broker unavailable");
    expect(message).toContain("fail closed");
    expect(message).toContain("Unsupported vault key file format");
    expect(connect).not.toHaveBeenCalled();
  });

  it("falls back to warn when the caller's logger has no error channel", async () => {
    getVaultService.mockRejectedValue(new Error(KEYRING_ERROR));
    const warn = vi.fn();

    startVaultBrokerControl({ platform: "linux", logger: { warn } });

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledTimes(1);
    });
    expect(String(warn.mock.calls[0][0])).toContain("player-one-vault broker unavailable");
  });

  it("start() rejects with the keyring error before touching the socket", async () => {
    getVaultService.mockRejectedValue(new Error(KEYRING_ERROR));
    const connect = vi.fn(() => {
      throw new Error("must not reach the socket when the service is dead");
    });
    const client = new VaultBrokerControlClient({ platform: "linux", connect });

    await expect(client.start()).rejects.toThrow(/Unsupported vault key file format/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("stays a no-op on non-linux platforms even with a rejecting service", async () => {
    getVaultService.mockRejectedValue(new Error(KEYRING_ERROR));
    const client = new VaultBrokerControlClient({ platform: "darwin" });

    await expect(client.start()).resolves.toBeUndefined();
  });
});
