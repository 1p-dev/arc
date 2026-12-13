/** What else a router's address change affects: its other accounts (whose keys go to the new address) and its management key (which is unlinked). */
export type AddressAlsoMoves = { accounts: string[]; managementKey: boolean };

const ROUTER_WIRE_SUFFIXES = [
  "/openai/v1/chat/completions",
  "/openai/v1/responses",
  "/openai/v1/models",
  "/openai/v1",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
  "/v1/models",
  "/v1beta/models",
  "/v1beta",
  "/v1",
] as const;

/** Whether the shown address hides a path segment (`***`), so it cannot start the field as the stored address. */
export function isMaskedAddress(address: string | undefined): boolean {
  return Boolean(address?.includes("***"));
}

/**
 * Normalize a CLIProxyAPI router URL down to its canonical router root, mirroring the server's
 * `normalizeRouterUpstreamRootUrl` (`runtime/src/gateway/router-panel/config.ts`):
 * - lowercases scheme and host and strips default `:80`/`:443` via `URL.origin`;
 * - strips trailing slashes and CLIProxyAPI wire suffixes longest-first, case-insensitively;
 * - preserves reverse-proxy path prefixes and their case, non-default ports, scheme, and
 *   `localhost` vs `127.0.0.1`;
 * - fails closed (`undefined`) on missing/invalid URLs, non-http(s), userinfo, query, fragment,
 *   or masked (`***`) display addresses.
 */
export function normalizeRouterRootUrl(address: string | undefined): string | undefined {
  const trimmed = (address ?? "").trim();
  if (!trimmed || isMaskedAddress(trimmed)) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    let pathname = parsed.pathname.replace(/\/+$/, "");
    const lowerPath = pathname.toLowerCase();
    for (const suffix of ROUTER_WIRE_SUFFIXES) {
      if (lowerPath === suffix || lowerPath.endsWith(suffix)) {
        pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/, "");
        break;
      }
    }
    return `${parsed.origin}${pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * True only when both addresses normalize to the exact same CLIProxyAPI router root.
 * Fails closed (`false`) when either address is missing, malformed, masked, or carries
 * userinfo, query, or fragment.
 */
export function isSameRouterAddress(
  existingBaseUrl: string | undefined,
  nextBaseUrl: string | undefined,
): boolean {
  const existingRoot = normalizeRouterRootUrl(existingBaseUrl);
  const nextRoot = normalizeRouterRootUrl(nextBaseUrl);
  return existingRoot !== undefined && nextRoot !== undefined && existingRoot === nextRoot;
}

/**
 * The address as two fields compare it: normalized to its router root when valid,
 * falling back to lowercased trimmed text for incomplete input while typing.
 */
export function comparableAddress(address: string | undefined): string {
  const root = normalizeRouterRootUrl(address);
  if (root !== undefined) {
    return root;
  }
  const trimmed = (address ?? "").trim();
  return trimmed ? trimmed.replace(/\/+$/, "").toLowerCase() : "";
}
