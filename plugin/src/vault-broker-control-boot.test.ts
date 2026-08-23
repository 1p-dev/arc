import { afterEach, describe, expect, it, vi } from "vitest";

// The incident this suite exists for: a tenant keyring.json carrying an ACL
// (mode 0640) made getVaultService() reject at plugin boot. The rejection sat
// in an unobserved field, Node raised unhandledRejection, and the WHOLE
// gateway crash-looped (v0.3.170, 2026-08-23). Permission problems now load
// anyway (see key-provider), but the class remains — a corrupt keyring, a
// missing key, an unlock failure all still reject here. A broken vault must
// cost vault, never the gateway: boot survives, the failure lands ONCE as an
// ERROR carrying the reason, and secure use fails closed.
const KEYRING_ERROR =
  "Unsupported vault key file format: /data/state/vault-keys/keyring.json " +
  "(fix the file, then restart; secure use fails closed until then)";

const getVaultService = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/vault", () => ({ getVaultService }));

import {
  resetVaultBrokerControlForTests,
  startVaultBrokerControl,
  VaultBrokerControlClient,
} from "./vault-broker-control.js";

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
    // gateway process died in production.
    startVaultBrokerControl({ platform: "linux", logger: { error, warn }, connect });

    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledTimes(1);
    });
    // ERROR level, not warn: a gateway running with its vault dead must not
    // read like routine noise.
    expect(warn).not.toHaveBeenCalled();
    const message = String(error.mock.calls[0]![0]);
    expect(message).toContain("easy-vault broker unavailable");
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
    expect(String(warn.mock.calls[0]![0])).toContain("easy-vault broker unavailable");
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
