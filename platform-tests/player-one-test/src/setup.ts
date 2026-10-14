/**
 * Environment configuration and test context lifecycle.
 */

import { readFileSync } from "fs";
import { resolve } from "path";
import { homedir } from "os";
import type { TestConfig } from "./types.js";
import { GatewayTestClient, PairingRequiredError } from "./gateway-client.js";
import { GatewaySSH } from "./ssh-client.js";
import { TraceCollector } from "./trace-collector.js";

function normaliseHttpUrl(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  if (!/^https?:\/\//i.test(value) && !/^wss?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function normaliseWsUrl(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  if (!/^https?:\/\//i.test(value) && !/^wss?:\/\//i.test(value)) value = `wss://${value}`;
  const url = new URL(value);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

/**
 * Load test configuration from environment variables.
 * Reads from process.env; call with a .env loader if needed.
 */
/**
 * An explicit dual-read, and one of the few places the rule allows one.
 *
 * This package compiles with `rootDir: "src"`, so it cannot import the canon
 * pair table; and the values arrive from a `.env.test` file loaded INTO the
 * test process after `applyPlayerOneEnvAliases` would have run -- which under vitest
 * it does not run at all. So neither half of the boot mapping reaches these two
 * names, and a bare Player One read would stop seeing every `.env.test` written
 * before the flip. Easy wins, empty is not a value, and the legacy spelling
 * keeps working for the compat window (r2-envs, 2026-09-03).
 */
function readHarnessEnv(easy: string, legacy: string): string {
  const playerOneValue = (process.env[easy] ?? "").trim();
  return playerOneValue || (process.env[legacy] ?? "").trim();
}

export function loadConfig(): TestConfig {
  const rawUrl = readHarnessEnv("PLAYER_ONE_URL", "PLAYER_ONE_URL");
  const token = readHarnessEnv("PLAYER_ONE_TOKEN", "PLAYER_ONE_TOKEN");

  if (!rawUrl) throw new Error("PLAYER_ONE_URL is required");
  if (!token) throw new Error("PLAYER_ONE_TOKEN is required");

  return {
    gatewayUrl: normaliseHttpUrl(rawUrl),
    gatewayWsUrl: normaliseWsUrl(rawUrl),
    gatewayToken: token,
    sshHost: process.env.GATEWAY_SSH_HOST ?? "player-one.gateway",
    sshUser: process.env.GATEWAY_SSH_USER ?? "operator",
    sshKeyPath: process.env.GATEWAY_SSH_KEY ?? resolve(homedir(), ".ssh", "id_ed25519"),
    requestTimeoutMs: parseInt(process.env.TEST_TIMEOUT_MS ?? "30000", 10),
  };
}

export type TestContext = {
  config: TestConfig;
  client: GatewayTestClient;
  ssh: GatewaySSH;
  collector: TraceCollector;
};

/**
 * Retry a function up to `maxAttempts` times with a delay between attempts.
 */
async function retry<T>(
  fn: () => Promise<T>,
  maxAttempts: number,
  delayMs: number,
  label: string,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        console.warn(
          `[player-one-test] ${label} failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms...`,
        );
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

/**
 * Create a full test context with runtime client, SSH, and trace collector.
 * Call `teardown()` when done.
 *
 * SSH and WebSocket connections are retried once on transient failures.
 */
export async function createTestContext(
  opts: { connectWs?: boolean; connectSsh?: boolean } = {},
): Promise<TestContext> {
  const config = loadConfig();
  const client = new GatewayTestClient({
    wsUrl: config.gatewayWsUrl,
    httpUrl: config.gatewayUrl,
    token: config.gatewayToken,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const ssh = new GatewaySSH({
    host: config.sshHost,
    username: config.sshUser,
    privateKeyPath: config.sshKeyPath,
  });
  const collector = new TraceCollector(client);

  // Connect SSH first -- we may need it to approve device pairing.
  // Retry once on transient connection failures.
  if (opts.connectSsh !== false) {
    await retry(() => ssh.connect(), 2, 2000, "SSH connect");
  }

  if (opts.connectWs !== false) {
    try {
      await retry(() => client.connect(), 2, 2000, "WebSocket connect");
    } catch (err) {
      if (err instanceof PairingRequiredError && ssh.isConnected) {
        // Auto-approve the pairing request via SSH, then reconnect
        console.log(`[player-one-test] Device pairing required. Auto-approving via SSH (requestId: ${err.requestId})...`);
        // The Player One CLI approves through the running gateway (device.pair.approve)
        // and falls back to the store on its own. Absolute paths: a
        // non-interactive SSH login does not carry ~/.npm-global/bin on PATH,
        // and the clawdbot package dir this once shelled into no longer exists.
        const requestId = err.requestId.replace(/[^A-Za-z0-9_-]/g, "");
        await ssh.exec(`~/.npm-global/bin/player-one devices approve ${requestId}`).catch(async () => {
          await ssh.exec(`~/.npm-global/bin/player-one devices approve ${requestId} 2>/dev/null || true`);
        });
        // Brief pause for pairing to propagate
        await new Promise((r) => setTimeout(r, 1000));
        // Reconnect with the same device identity
        await client.connect();
        console.log("[player-one-test] Device paired and connected successfully.");
      } else {
        throw err;
      }
    }
  }

  return { config, client, ssh, collector };
}

/**
 * Tear down a test context, closing all connections.
 */
export async function teardownTestContext(ctx: TestContext): Promise<void> {
  ctx.collector.stop();
  ctx.client.close();
  ctx.ssh.close();
}
