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

export type RcloneBrokeredRemoteInput = {
  backend: string;
  accessToken: string; // secret-scan-ok: short-lived in-memory projection
  expiresAt: number;
  lease: string;
  tokenUrl: string;
  options: Readonly<Record<string, string>>;
};

function validateAndSerializeBrokeredToken(input: RcloneBrokeredRemoteInput): string {
  const expiry = new Date(input.expiresAt);
  if (!Number.isFinite(expiry.getTime())) {
    throw new Error("cloud drive access token expiry is invalid");
  }
  if (!/^[a-z]+$/u.test(input.backend)) {
    throw new Error("rclone backend is invalid");
  }
  return JSON.stringify({
    access_token: input.accessToken, // secret-scan-ok: short-lived in-memory rclone token
    token_type: "Bearer",
    refresh_token: input.lease, // secret-scan-ok: broker lease, not a provider token
    expiry: expiry.toISOString(),
  });
}

/**
 * A remote whose token refreshes through the gateway's loopback broker: rclone
 * holds a short-lived access token and an opaque lease in place of a refresh
 * token, and `token_url` points at the broker, which refreshes through the
 * connection service. The options are already validated against the
 * provider's allow-list (`cloud-drive-providers.ts`).
 *
 * Used for daemon mode (`rcloneRc` over HTTP). Child mode uses
 * {@link buildRcloneBrokeredChildEnv} so credentials stay in the child's
 * environment (`/proc/<pid>/environ`, mode 0400) instead of world-readable
 * process arguments (`/proc/<pid>/cmdline`).
 */
export function buildRcloneBrokeredConnection(input: RcloneBrokeredRemoteInput): string {
  const serialized = validateAndSerializeBrokeredToken(input);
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

const RESERVED_BROKERED_OPTION_KEYS = new Set(["client_id", "client_secret", "token", "token_url"]);

/**
 * Backend environment variables (`RCLONE_<BACKEND>_*`) for a child-mode
 * memory-only remote (`:<backend>:<path>`). Keeps the short-lived access token,
 * broker lease, and broker URL out of child process argv while preserving
 * rclone's `--config=""` memory-only behavior and `:<backend>:<path>` bisync
 * session naming.
 */
export function buildRcloneBrokeredChildEnv(input: RcloneBrokeredRemoteInput): Record<string, string> {
  const serialized = validateAndSerializeBrokeredToken(input);
  const prefix = `RCLONE_${input.backend.toUpperCase()}_`;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.options)) {
    if (!/^[a-z0-9_]+$/u.test(key)) {
      throw new Error("rclone option key is invalid");
    }
    if (RESERVED_BROKERED_OPTION_KEYS.has(key)) {
      throw new Error(`rclone option key '${key}' is reserved for broker credentials`);
    }
    env[`${prefix}${key.toUpperCase()}`] = value;
  }
  env[`${prefix}CLIENT_ID`] = BROKER_CLIENT;
  env[`${prefix}CLIENT_SECRET`] = BROKER_CLIENT; // secret-scan-ok: placeholder, not a credential
  env[`${prefix}TOKEN`] = serialized; // secret-scan-ok: in-memory projection
  env[`${prefix}TOKEN_URL`] = input.tokenUrl;
  return env;
}
