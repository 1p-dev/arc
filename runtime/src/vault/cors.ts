import type { IncomingHttpHeaders } from "http";

export const VAULT_ALLOW_LOOPBACK_ORIGINS_ENV = "PLAYER_ONE_VAULT_ALLOW_LOOPBACK_ORIGINS";

interface VaultCorsOptions {
  allowLoopbackOrigins?: boolean;
}

function environmentFlagEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

export function vaultRequestOrigin(
  headers: Pick<IncomingHttpHeaders, "host" | "origin">,
  options: VaultCorsOptions = {},
): string | undefined {
  const origin = headers.origin;
  if (typeof origin !== "string" || !origin) {
    return "server";
  }

  try {
    const parsed = new URL(origin);
    const host = new URL(`http://${headers.host ?? ""}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }

    const originIsLoopback = isLoopbackHostname(parsed.hostname);
    const hostIsLoopback = isLoopbackHostname(host.hostname);
    const allowLoopbackOrigins =
      options.allowLoopbackOrigins ?? environmentFlagEnabled(process.env[VAULT_ALLOW_LOOPBACK_ORIGINS_ENV]);

    if (parsed.hostname !== host.hostname && !(originIsLoopback && (hostIsLoopback || allowLoopbackOrigins))) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function vaultCorsHeaders(
  headers: Pick<IncomingHttpHeaders, "host" | "origin">,
  options: VaultCorsOptions = {},
): Record<string, string> | undefined {
  const origin = vaultRequestOrigin(headers, options);
  if (!origin) {
    return undefined;
  }
  if (origin === "server") {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}
