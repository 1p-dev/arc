import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gatewayServerLoaded = vi.fn();
const reconcileHostApps = vi.fn(async () => ({ launched: 0, total: 0 }));
const launchApp = vi.fn(async () => ({ pid: 9999 }));
const gatewayStatusCommand = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock("../../gateway/server.js", () => {
  gatewayServerLoaded();
  return {
    startGatewayServer: vi.fn(async () => ({ close: vi.fn(async () => {}) })),
  };
});

vi.mock("../../agents/tools/host-site.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/host-site.js")>()),
  reconcileHostApps: (...args: Parameters<typeof reconcileHostApps>) => reconcileHostApps(...args),
}));

vi.mock("../../agents/tools/host-app/supervisor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/host-app/supervisor.js")>()),
  launchApp: (...args: Parameters<typeof launchApp>) => launchApp(...args),
}));

vi.mock("../../commands/gateway-status.js", () => ({
  gatewayStatusCommand: (...args: unknown[]) => gatewayStatusCommand(...args),
}));

describe("gateway CLI subcommands do not eagerly load the gateway server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("registers gateway CLI and runs a non-run subcommand without importing gateway/server.js or launching hosted apps", async () => {
    const { registerGatewayCli } = await import("./register.js");
    const program = new Command();
    program.exitOverride();
    registerGatewayCli(program);

    // Loading `1p gateway ...` (status, call, probe, health, etc.) must not
    // pull in `gateway/server.js` (and its boot-only side effects) until
    // `gateway run` actually starts the server.
    expect(gatewayServerLoaded).not.toHaveBeenCalled();
    expect(reconcileHostApps).not.toHaveBeenCalled();
    expect(launchApp).not.toHaveBeenCalled();

    await program.parseAsync(["node", "1p", "gateway", "status", "--no-probe"]);
    expect(gatewayServerLoaded).not.toHaveBeenCalled();
    expect(reconcileHostApps).not.toHaveBeenCalled();
    expect(launchApp).not.toHaveBeenCalled();
  });
});
