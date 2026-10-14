import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { claimGatewayProcessOwnership, type GatewayProcessOwnershipClaim } from "../infra/gateway-process-context.js";

// mai, 2026-09-27: turning Telegram exec approvals on crashed the channel at
// start. Its approval client resolved the gateway token the way a CLI does, the
// vault reference in `gateway.auth.token` has no resolver there, and the throw
// ended the Telegram monitor. The client now takes the credential the gateway
// resolved at boot, and a start that still fails never takes the channel down.

const constructed = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("./client.js", () => ({
  GatewayClient: class {
    constructor(options: Record<string, unknown>) {
      constructed.options.push(options);
    }
  },
}));

const { createOperatorApprovalsGatewayClient, startExecApprovalHandlerSafely } =
  await import("./operator-approvals-client.js");
const { clearInProcessGatewayCredential, publishInProcessGatewayCredential, readInProcessGatewayCredential } =
  await import("./in-process-credential.js");

const LIVE_TOKEN = "the-token-the-gateway-accepts"; // secret-scan-ok: test fixture

/** A bare-metal install: the gateway token is a Vault item, as on mai. */
const vaultTokenConfig = {
  gateway: {
    mode: "local",
    bind: "loopback",
    port: 18789,
    auth: { mode: "token", token: { source: "vault", provider: "easy", id: "gateway-token-item" } },
  },
} as unknown as PlayerOneConfig;

describe("the exec-approval client's gateway credential", () => {
  let ownership: GatewayProcessOwnershipClaim | undefined;

  beforeEach(() => {
    constructed.options.length = 0;
    // Inside the gateway process, as the systemd unit runs it.
    vi.stubEnv("PLAYER_ONE_SERVICE_KIND", "gateway");
    vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", "env-token-from-the-unit");
    for (const name of ["PLAYER_ONE_GATEWAY_LISTEN_URL", "PLAYER_ONE_GATEWAY_LISTEN_URL", "PLAYER_ONE_GATEWAY_PORT"]) {
      vi.stubEnv(name, "");
    }
    ownership = claimGatewayProcessOwnership();
  });

  afterEach(() => {
    clearInProcessGatewayCredential();
    ownership?.release();
    vi.unstubAllEnvs();
  });

  it("is the credential the running gateway resolved at boot", async () => {
    publishInProcessGatewayCredential({ token: LIVE_TOKEN });

    await createOperatorApprovalsGatewayClient({ config: vaultTokenConfig, clientDisplayName: "Telegram" });

    expect(constructed.options).toHaveLength(1);
    expect(constructed.options[0]?.url).toBe("ws://127.0.0.1:18789");
    expect(constructed.options[0]?.token).toBe(LIVE_TOKEN);
    expect(constructed.options[0]?.scopes).toEqual(["operator.approvals"]);
  });

  it("is resolved from the config when the gateway has published none, which is what threw on mai", async () => {
    await expect(
      createOperatorApprovalsGatewayClient({ config: vaultTokenConfig, clientDisplayName: "Telegram" }),
    ).rejects.toThrow("gateway.auth.token");
  });

  it("is never offered for another target", async () => {
    publishInProcessGatewayCredential({ token: LIVE_TOKEN });
    const plainConfig = {
      gateway: { mode: "local", auth: { mode: "token", token: "configured-token" } }, // secret-scan-ok: test fixture
    } as unknown as PlayerOneConfig;

    await createOperatorApprovalsGatewayClient({
      config: plainConfig,
      gatewayUrl: "wss://elsewhere.example:443",
      clientDisplayName: "Telegram",
    });

    expect(constructed.options[0]?.token).not.toBe(LIVE_TOKEN);
  });

  it("is gone once the gateway lifecycle ends", () => {
    publishInProcessGatewayCredential({ token: LIVE_TOKEN });
    expect(readInProcessGatewayCredential()?.token).toBe(LIVE_TOKEN);
    ownership?.release();
    ownership = undefined;
    expect(readInProcessGatewayCredential()).toBeUndefined();
  });
});

describe("startExecApprovalHandlerSafely", () => {
  it("logs a start that throws and lets the caller carry on", async () => {
    const log = vi.fn();
    const started = await startExecApprovalHandlerSafely({
      handler: {
        start: async () => {
          throw new Error("gateway.auth.token is configured as a secret reference but is unavailable");
        },
      },
      label: "[telegram] exec approvals (main)",
      log,
    });

    expect(started).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("[telegram] exec approvals (main)");
    expect(log.mock.calls[0]?.[0]).toContain("gateway.auth.token");
  });

  it("reports a start that worked", async () => {
    const log = vi.fn();
    await expect(
      startExecApprovalHandlerSafely({ handler: { start: async () => undefined }, label: "x", log }),
    ).resolves.toBe(true);
    expect(log).not.toHaveBeenCalled();
  });
});
