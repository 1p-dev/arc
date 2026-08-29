/**
 * The one voice-bot tunnel client per process, and its boot-time creation.
 *
 * The client used to be cached on `globalThis.__voiceTunnelClient` from the
 * plugin's `installVoiceTunnelAndRpcs`, because the plugin loader evaluates its
 * modules more than once and without the guard each evaluation opened its own
 * socket to the voice-bot. That is the same hazard as the three other slots this
 * chunk has retired, so it moves onto the same mechanism, and the `voice.*`
 * handlers read the client from here rather than from a closure.
 */
import * as fs from "node:fs";

import { resolveEasyConfigPath, resolveEasyStateDir } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVoiceBotUrl } from "./config.js";
import { VoiceTunnelClient } from "./tunnel.js";

type TunnelLogger = {
  info: (msg: string, ...args: unknown[]) => void;
  warn: (msg: string, ...args: unknown[]) => void;
  error: (msg: string, ...args: unknown[]) => void;
};

type VoiceTunnelState = { client: VoiceTunnelClient | null };

const tunnelState = resolveGlobalSingleton<VoiceTunnelState>(
  Symbol.for("easy.voice.tunnel-client"),
  () => ({ client: null }),
);

/**
 * The token the tunnel authenticates with. Env wins; the config file is the
 * fallback so the supervisor's `pnpm gateway:dev`, which exports neither, can
 * still bring voice up after a restart. Matches `getGatewayToken()` in the
 * plugin's HTTP handler.
 */
export function resolveVoiceTunnelGatewayToken(): string | undefined {
  const fromEnv =
    process.env.OPENCLAW_GATEWAY_TOKEN?.trim() || process.env.CLAWDBOT_GATEWAY_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveEasyConfigPath(), "utf-8")) as {
      gateway?: { auth?: { token?: unknown } };
    };
    const token = parsed?.gateway?.auth?.token;
    return typeof token === "string" && token.trim() ? token.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The live client, or null when voice is not configured on this instance. */
export function getVoiceTunnelClient(): VoiceTunnelClient | null {
  return tunnelState.client;
}

/**
 * Create and connect the tunnel once. Called from the plugin's boot, which is
 * where it has always been called from and is the ordering the boot log
 * records; calling it again is a no-op that says so.
 */
export function ensureVoiceTunnel(logger: TunnelLogger): VoiceTunnelClient | null {
  if (tunnelState.client) {
    logger.info(`[voice-tunnel] reusing existing tunnel connection`);
    return tunnelState.client;
  }
  const voiceBotUrl = getVoiceBotUrl();
  const gatewayToken = resolveVoiceTunnelGatewayToken();
  if (!voiceBotUrl || !gatewayToken) return null;

  const client = new VoiceTunnelClient({
    voiceBotUrl,
    gatewayToken,
    stateDir: resolveEasyStateDir(),
    logger,
  });
  tunnelState.client = client;
  client.connect();
  logger.info(`[voice-tunnel] client created, connecting to ${voiceBotUrl}`);
  return client;
}

/** Tests only; the gateway restarts instead. */
export function resetVoiceTunnelForTests(): void {
  tunnelState.client = null;
}
