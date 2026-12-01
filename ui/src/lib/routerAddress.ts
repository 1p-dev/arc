/** What else a router's address change sends to the new address: its other accounts, by name, and its management key. */
export type AddressAlsoMoves = { accounts: string[]; managementKey: boolean };

/** Whether the shown address hides a path segment (`***`), so it cannot start the field as the stored address. */
export function isMaskedAddress(address: string | undefined): boolean {
  return Boolean(address?.includes("***"));
}

/** The address as two fields compare it: trimmed, without trailing slashes, lower case. */
export function comparableAddress(address: string | undefined): string {
  return (address ?? "").trim().replace(/\/+$/, "").toLowerCase();
}
