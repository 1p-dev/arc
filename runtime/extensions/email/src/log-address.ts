// Email addresses are contact details, so the email channel's log lines name
// at most an address's domain: `alice@example.org` is logged as `example.org`.
// The full address stays where the operator reads it on purpose: the session
// key, the operator alert, the dry run and the webhook's answer to its caller.

const ADDRESS = /[^\s@<>"'(),;:[\]]+@([A-Za-z0-9.-]+[A-Za-z0-9])/g;

/** The domain of an address, for a log line; `none` when there is no address. */
export function logDomain(address: string | null | undefined): string {
  const domain = (address ?? "")
    .slice((address ?? "").lastIndexOf("@") + 1)
    .trim()
    .toLowerCase();
  return address?.includes("@") && /^[a-z0-9.-]+$/.test(domain) ? domain : "none";
}

/**
 * Free text bound for a log line (a filter's reason, an error message) with
 * every address in it reduced to `*@domain`. A filter's reason names the
 * sender it refused (`sender not in allowFrom: <address>`), and the log keeps
 * which rule fired without keeping who it fired on.
 */
export function redactAddresses(text: string): string {
  return text.replace(ADDRESS, (_match, domain: string) => `*@${domain.toLowerCase()}`);
}
