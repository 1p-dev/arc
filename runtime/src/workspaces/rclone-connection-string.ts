/**
 * rclone connection strings (`:backend,key='value',...:`) for remotes that live
 * only in a child's memory. Values are single-quoted with quotes doubled, the
 * form rclone parses back to the exact value.
 */

export function quoteRcloneConnectionValue(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** The dummy client rclone sends to the broker; the real client never leaves the gateway. */
const BROKER_CLIENT = "player-one-broker";

/**
 * A remote whose token refreshes through the gateway's loopback broker: rclone
 * holds a short-lived access token and an opaque lease in place of a refresh
 * token, and `token_url` points at the broker, which refreshes through the
 * connection service. The options are already validated against the
 * provider's allow-list (`cloud-drive-providers.ts`).
 */
export function buildRcloneBrokeredConnection(input: {
  backend: string;
  accessToken: string; // secret-scan-ok: short-lived in-memory projection
  expiresAt: number;
  lease: string;
  tokenUrl: string;
  options: Readonly<Record<string, string>>;
}): string {
  const expiry = new Date(input.expiresAt);
  if (!Number.isFinite(expiry.getTime())) {
    throw new Error("cloud drive access token expiry is invalid");
  }
  if (!/^[a-z]+$/u.test(input.backend)) {
    throw new Error("rclone backend is invalid");
  }
  const serialized = JSON.stringify({
    access_token: input.accessToken, // secret-scan-ok: short-lived in-memory rclone token
    token_type: "Bearer",
    refresh_token: input.lease, // secret-scan-ok: broker lease, not a provider token
    expiry: expiry.toISOString(),
  });
  return (
    [
      `:${input.backend}`,
      `client_id=${quoteRcloneConnectionValue(BROKER_CLIENT)}`,
      `client_secret=${quoteRcloneConnectionValue(BROKER_CLIENT)}`, // secret-scan-ok: placeholder, not a credential
      `token=${quoteRcloneConnectionValue(serialized)}`, // secret-scan-ok: in-memory projection
      `token_url=${quoteRcloneConnectionValue(input.tokenUrl)}`,
      ...Object.entries(input.options).map(([key, value]) => `${key}=${quoteRcloneConnectionValue(value)}`),
    ].join(",") + ":"
  );
}
