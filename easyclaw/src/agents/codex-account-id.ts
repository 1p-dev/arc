/**
 * Codex stores the ChatGPT account id inside the access-token JWT's
 * `https://api.openai.com/auth` claim (`chatgpt_account_id`), not as a standalone
 * field. Every subscription call to the ChatGPT backend needs it in the
 * `chatgpt-account-id` header, and the canonical `openai-codex` auth profile does
 * NOT carry a separate `account_id`, so it has to be derived from the access token.
 *
 * This is a dependency-free leaf module on purpose: both a core path (Codex CLI
 * credential provisioning) and the bundled image-generation adapter in
 * `extensions/openai/` need it, and routing the extension through
 * `cli-credentials.ts` would drag that module's whole graph into every provider
 * load. See the import-graph budget guard in `src/plugin-sdk/`.
 */
export function deriveCodexAccountId(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  if (parts.length < 2) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = payload["https://api.openai.com/auth"];
    if (auth && typeof auth === "object") {
      const id = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === "string" && id) {
        return id;
      }
    }
  } catch {
    // opaque / non-JWT access token -> no derivable account id
  }
  return undefined;
}
