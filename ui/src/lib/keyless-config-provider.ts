/**
 * Whether a `models.providers` entry from the config runs with no key: the
 * keyless sources the runtime's chat dispatch accepts, as `onboard.status`
 * counts them (runtime `auth-profiles/onboard-status.ts`, `runsWithoutKey`).
 * A config entry holds no key (an inline key is retired, plan
 * one-provider-connection, phase 7), so any other config-only entry has no
 * connection: the Accounts page does not list it as usable, and the re-add
 * notice names it. The host's Vertex credentials are not visible here; the
 * runtime lists a Vertex entry itself when the host has them.
 */
import type { ConnectableProvider } from "@/lib/providerConnectCards";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]"]);

function isLoopbackUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(value.trim()).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Derive provider ids that run without an API key from `providers.available` metadata. */
export function keylessProviderIdsFromAvailable(rows: readonly ConnectableProvider[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.catalogWithoutAuth === true || row.connectCards?.some((card) => card.auth === "keyless")) {
      ids.add(row.id.trim().toLowerCase());
    }
  }
  return ids;
}

export function configEntryRunsWithoutKey(
  id: string,
  entry: unknown,
  keylessProviderIds?: ReadonlySet<string>,
): boolean {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as { auth?: unknown; baseUrl?: unknown; api?: unknown; models?: unknown };
  const provider = id.trim().toLowerCase();
  if (e.auth === "aws-sdk") return true;
  if (keylessProviderIds) {
    if (keylessProviderIds.has(provider)) return true;
  } else if (provider === "ollama" || provider === "amazon-bedrock") {
    return true;
  }
  return (
    (e.auth === undefined || e.auth === "api-key") &&
    isLoopbackUrl(e.baseUrl) &&
    typeof e.api === "string" &&
    e.api.trim().length > 0 &&
    Array.isArray(e.models) &&
    e.models.length > 0
  );
}
