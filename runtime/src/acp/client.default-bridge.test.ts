/**
 * `1p acp client` with no `--server` starts `1p acp` as its bridge, and the
 * bridge must reach the gateway with a credential the gateway knows (#781).
 *
 * The client used to mint a local runtime capability in its OWN process and
 * hand the token to the bridge. That store is in memory, so only a capability
 * minted inside the gateway process can authenticate: the gateway had never
 * seen the token, fell back to comparing it with its shared token, and refused
 * the bridge with `token_mismatch`.
 *
 * The three processes are played in turn, in one: the client (up to the point
 * it spawns the bridge), the bridge (the real `serveAcpGateway`, run under the
 * environment the client gave it, up to the credential it presents), and the
 * gateway (the real connect authorisation, with a capability store that holds
 * nothing the client minted, because it is another process's memory).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SPAWNED = "test: bridge spawn captured";
const PRESENTED = "test: bridge credential captured";

const captured = vi.hoisted(() => ({
  spawns: [] as Array<{ command: string; args: string[]; env: Record<string, string | undefined> }>,
  gatewayClients: [] as Array<{ url?: string; token?: string; password?: string }>,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn((command: string, args: string[], options: { env: Record<string, string | undefined> }) => {
    captured.spawns.push({ command, args, env: { ...options.env } });
    throw new Error(SPAWNED);
  }),
}));

// The client puts its own CLI on PATH for the child; not this worker's business.
vi.mock("../infra/path-env.js", () => ({ ensurePlayerOneCliOnPath: () => {} }));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({ gateway: { mode: "local" } }),
}));

// The bridge's gateway connection, stopped at the credential it would present.
vi.mock("../gateway/client.js", () => ({
  GatewayClient: class {
    readonly #onConnectError: (err: Error) => void;
    constructor(opts: { url?: string; token?: string; password?: string; onConnectError: (err: Error) => void }) {
      captured.gatewayClients.push({ url: opts.url, token: opts.token, password: opts.password });
      this.#onConnectError = opts.onConnectError;
    }
    start() {
      this.#onConnectError(new Error(PRESENTED));
    }
    stop() {}
  },
}));

import { authorizeWsControlUiGatewayConnect, resolveGatewayAuth } from "../gateway/auth.js";
import {
  authenticateLocalRuntimeGatewayCapability,
  clearLocalRuntimeGatewayCapabilitiesForTest,
} from "../gateway/local-runtime-capability.js";
import { createAcpClient } from "./client.js";
import { serveAcpGateway } from "./server.js";

const CLI_GATEWAY_TOKEN = "cli-gateway-token-781"; // pragma: allowlist secret
const CLI_CONFIG_PATH = "/tmp/player-one-acp-781/1p.json";

beforeEach(() => {
  captured.spawns.length = 0;
  captured.gatewayClients.length = 0;
  clearLocalRuntimeGatewayCapabilitiesForTest();
  // The strict (vault-native) profile scrubs child environments hardest.
  vi.stubEnv("PLAYER_ONE_VAULT_INSTALLATION_PROFILE", "vault-native");
  // How the CLI on this host reaches its gateway: the shared token in its env,
  // and its own config file.
  vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", CLI_GATEWAY_TOKEN);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", CLI_CONFIG_PATH);
  vi.stubEnv("OPENAI_API_KEY", "provider-key-781"); // pragma: allowlist secret
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearLocalRuntimeGatewayCapabilitiesForTest();
});

/** Phase 1: the client, up to its bridge's spawn. */
async function spawnBridge(opts: Parameters<typeof createAcpClient>[0]) {
  await expect(createAcpClient({ cwd: "/tmp/player-one-acp-781/work", ...opts })).rejects.toThrow(SPAWNED);
  const spawn = captured.spawns.at(-1);
  if (!spawn) {
    throw new Error("the client never spawned a bridge");
  }
  return spawn;
}

/** Phase 2: the bridge, run under exactly the environment the client gave it. */
async function credentialTheBridgePresents(bridgeEnv: Record<string, string | undefined>) {
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(bridgeEnv)])) {
    vi.stubEnv(key, bridgeEnv[key]);
  }
  vi.spyOn(process, "once").mockImplementation((() => process) as typeof process.once);
  try {
    await expect(serveAcpGateway({})).rejects.toThrow(PRESENTED);
  } finally {
    vi.unstubAllEnvs();
  }
  const presented = captured.gatewayClients.at(-1);
  if (!presented) {
    throw new Error("the bridge never connected");
  }
  return presented;
}

describe("1p acp client's default bridge", () => {
  it("presents the credential the CLI uses for the gateway, and the gateway accepts it", async () => {
    const bridge = await spawnBridge({});
    expect(bridge.args.at(-1)).toBe("acp");

    const presented = await credentialTheBridgePresents(bridge.env);

    // Phase 3: the gateway. Its capability store is its own memory, so nothing
    // the client minted in the client's process is in it, and the handshake
    // falls through to the shared-token check.
    clearLocalRuntimeGatewayCapabilitiesForTest();
    const capability = authenticateLocalRuntimeGatewayCapability({
      token: presented.token,
      remoteAddress: "127.0.0.1",
      isDirectConnection: true,
    });
    const verdict = await authorizeWsControlUiGatewayConnect({
      auth: resolveGatewayAuth({ authConfig: { mode: "token", token: CLI_GATEWAY_TOKEN } }),
      connectAuth: { token: presented.token },
    });
    expect(verdict).toEqual({ ok: true, method: "token" });
    expect(presented.token).toBe(CLI_GATEWAY_TOKEN);
    expect(capability.kind).toBe("unmatched");
  });

  it("runs with the CLI's own environment: its config and gateway settings, and no capability of the client's making", async () => {
    const bridge = await spawnBridge({});

    expect(bridge.env.PLAYER_ONE_CONFIG_PATH).toBe(CLI_CONFIG_PATH);
    expect(bridge.env.PLAYER_ONE_GATEWAY_TOKEN).toBe(CLI_GATEWAY_TOKEN);
    expect(bridge.env.PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY).toBeUndefined();
    expect(bridge.env.PLAYER_ONE_SHELL).toBe("acp-client");
  });

  it("starts where the gateway would have no runtime identity to bind a capability to", async () => {
    // Root on Linux (macOS and Windows have none at all): the client used to
    // refuse to start its own bridge here.
    vi.spyOn(process, "getuid").mockReturnValue(0);

    const bridge = await spawnBridge({});

    expect(bridge.env.PLAYER_ONE_GATEWAY_TOKEN).toBe(CLI_GATEWAY_TOKEN);
  });
});

describe("a custom --server", () => {
  it("still gets the clean environment: no gateway credential, no provider key, no capability", async () => {
    const bridge = await spawnBridge({ serverCommand: "/opt/other-acp-agent", serverArgs: ["--stdio"] });

    expect(bridge.env.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(bridge.env.OPENAI_API_KEY).toBeUndefined();
    expect(bridge.env.PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY).toBeUndefined();
    expect(bridge.env.PLAYER_ONE_SHELL).toBe("acp-client");
  });
});
