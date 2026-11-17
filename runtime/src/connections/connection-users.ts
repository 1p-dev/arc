/**
 * What else on the installation signs in with a connection, read from config: today an email inbox
 * whose IMAP and SMTP sign-in is the connection (`auth.mode: "oauth2"`). The Connections page says
 * so before a disconnect, and the gateway restarts those inboxes after one, so none of them keeps
 * reading Connected on a session that can no longer sign in again.
 */

export type ConnectionUser = { channel: "email"; accountId: string; address?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function connectionUsers(config: unknown, connectionId: string): ConnectionUser[] {
  const accounts = record(record(record(record(config)?.channels)?.email)?.accounts) ?? {};
  const users: ConnectionUser[] = [];
  for (const [accountId, raw] of Object.entries(accounts)) {
    const account = record(raw);
    const auth = record(account?.auth);
    if (auth?.mode !== "oauth2" || record(auth.connectionRef)?.id !== connectionId) {
      continue;
    }
    const address = typeof account?.address === "string" ? account.address : undefined;
    users.push({ channel: "email", accountId, ...(address ? { address } : {}) });
  }
  return users.toSorted((left, right) => left.accountId.localeCompare(right.accountId));
}
