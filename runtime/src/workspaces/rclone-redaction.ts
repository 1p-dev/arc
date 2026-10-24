/**
 * Strip in-memory rclone connection strings, and the secrets inside them, from
 * text that may reach a log, a sync history row, a chat card or a UI toast.
 * rclone echoes the remote it was given in its errors, so every message from a
 * memory-only command passes through here.
 */

const PLACEHOLDERS: Readonly<Record<string, string>> = {
  drive: "<google-drive-connection>:",
  dropbox: "<dropbox-connection>:",
  onedrive: "<onedrive-connection>:",
  box: "<box-connection>:",
};

const CONNECTION_PATTERN = /:(drive|dropbox|onedrive|box),(?:(?:'(?:''|[^'])*')|(?:"(?:""|[^"])*")|[^:'"])*:/gu;

function placeholderFor(secret: string): string {
  const backend = /^:([a-z]+),/u.exec(secret)?.[1];
  return (backend && PLACEHOLDERS[backend]) || "<redacted>";
}

/**
 * `redactions` are exact strings to remove (a connection string, an access
 * token, a broker lease); the pattern then catches any connection string the
 * caller did not know about.
 */
export function redactRcloneSecrets(message: string, redactions: readonly string[] = []): string {
  const exact = redactions.reduce(
    (redacted, secret) => (secret ? redacted.replaceAll(secret, placeholderFor(secret)) : redacted),
    message,
  );
  return exact.replace(CONNECTION_PATTERN, (_match, backend: string) => PLACEHOLDERS[backend] ?? "<redacted>");
}
