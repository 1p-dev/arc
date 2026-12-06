/**
 * Disambiguate human account names when two or more connected accounts share
 * the same display name (for example two accounts named "D1" on different
 * services): lines that list account names add the service in parentheses,
 * such as "D1 (Service A)", only where a collision exists.
 */

export interface NamedAccountEntry {
  id: string;
  name: string;
  serviceLabel: string;
}

export function disambiguateAccountNames(
  accounts: readonly NamedAccountEntry[],
): Record<string, string> {
  const counts = new Map<string, number>();
  for (const entry of accounts) {
    const key = entry.name.trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const out: Record<string, string> = {};
  for (const entry of accounts) {
    const trimmed = entry.name.trim();
    const key = trimmed.toLowerCase();
    const service = entry.serviceLabel.trim();
    if (
      trimmed &&
      service &&
      (counts.get(key) ?? 0) > 1 &&
      key !== service.toLowerCase()
    ) {
      out[entry.id] = `${trimmed} (${service})`;
    } else {
      out[entry.id] = trimmed || service;
    }
  }
  return out;
}
