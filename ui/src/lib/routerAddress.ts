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
 * The address as two fields compare it: trimmed and normalized to its router root (matching the server's
 * `normalizeCliProxyRootUrl` wire-suffix stripping), falling back to lowercased trimmed text for incomplete input.
 */
export function comparableAddress(address: string | undefined): string {
  const trimmed = (address ?? "").trim();
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.search && !parsed.hash) {
      let pathname = parsed.pathname.replace(/\/+$/, "");
      const lowerPath = pathname.toLowerCase();
      for (const suffix of ROUTER_WIRE_SUFFIXES) {
        if (lowerPath === suffix || lowerPath.endsWith(suffix)) {
          pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/, "");
          break;
        }
      }
      return `${parsed.origin}${pathname}`;
    }
  } catch {
    // Incomplete address while typing: fall back to trimmed string comparison.
  }
  return trimmed.replace(/\/+$/, "").toLowerCase();
}
