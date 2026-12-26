/**
 * OpenAI Codex extension's CLI credential projection hook (`ProviderCliProjection` for Codex):
 * projects the canonical `openai-codex:default` OAuth credential into `~/.codex/auth.json`,
 * preserving unknown top-level/token fields and keeping Codex's single-slot `:default` pin.
 *
 * The file carries the access token alone. OpenAI replaces the refresh token on every refresh, so two holders of one
 * sign each other out: Arc is the one that refreshes, and it writes the file again after each refresh.
 *
 * Leaf-only: filesystem resolution and atomic 0o600 writes are injected by core via
 * `CliProjectionFileContext`.
 */

import {
  deriveCodexAccountId,
  type CliProjectionFileContext,
  type CliProvisionResult,
  type ProviderCliProjection,
  type ResolvedOAuthCredential,
} from "player-one/plugin-sdk/provider-sign-in";

const CODEX_CLI_AUTH_RELATIVE_PATH = ".codex/auth.json";

// Codex has one on-disk login slot, and external CLI import maps that slot back
// to this exact canonical profile. Projecting any named account into it would
// later overwrite :default with the wrong account during CLI sync.
export const CODEX_CLI_PROJECTION_PROFILE_ID = "openai-codex:default";

export type CodexCliOauthInput = {
  access: string;
  expires?: number;
  accountId?: string;
  idToken?: string;
};

function extractStringField(cred: ResolvedOAuthCredential, ...keys: string[]): string | undefined {
  const record = cred as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) {
      return value;
    }
  }
  return undefined;
}

export function projectCodexCliFile(input: CodexCliOauthInput, ctx: CliProjectionFileContext): CliProvisionResult {
  if (!input.access) {
    return { provisioned: false, reason: "missing_tokens" };
  }
  const realPath = ctx.resolveRealPath(CODEX_CLI_AUTH_RELATIVE_PATH);
  const accountId = input.accountId || deriveCodexAccountId(input.access);
  const existing = (ctx.readJson(realPath) as Record<string, unknown> | null) ?? {};
  const existingTokens =
    existing.tokens && typeof existing.tokens === "object" ? (existing.tokens as Record<string, unknown>) : {};
  const payload = {
    ...existing,
    tokens: {
      ...existingTokens,
      access_token: input.access, // secret-scan-ok: runtime OAuth credential field
      // Empty, not absent: Codex's auth.json schema requires the field. Never Arc's own (above).
      refresh_token: "", // secret-scan-ok: deliberately empty
      // Codex's auth.json schema requires tokens.id_token; fall back to the access token
      // (same issuer, carries chatgpt_account_id) when no separate OIDC id_token is stored.
      id_token: input.idToken || input.access, // secret-scan-ok: runtime OAuth credential field
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: new Date().toISOString(),
  };
  try {
    ctx.writeJsonAtomic(realPath, payload);
    return { provisioned: true, path: realPath };
  } catch {
    return { provisioned: false, reason: "write_failed" };
  }
}

export const codexCliProjection: ProviderCliProjection = {
  harness: "codex",
  // Honors `~/.codex` (the default + what tenants use); a custom `CODEX_HOME` is not
  // followed by the writer (only the reader resolves it), matching base cli-credentials.ts.
  homeName: ".codex",
  stateName: "codex",
  selectProfile: ({ provider, store }) =>
    store.profiles[CODEX_CLI_PROJECTION_PROFILE_ID]?.type === "oauth" &&
    store.profiles[CODEX_CLI_PROJECTION_PROFILE_ID]?.provider === provider
      ? CODEX_CLI_PROJECTION_PROFILE_ID
      : undefined,
  hasCredentialFile: (ctx) => {
    const raw = ctx.readJson(ctx.resolvePath(CODEX_CLI_AUTH_RELATIVE_PATH));
    if (!raw || typeof raw !== "object") {
      return false;
    }
    const tokens = (raw as Record<string, unknown>).tokens;
    if (!tokens || typeof tokens !== "object") {
      return false;
    }
    const record = tokens as Record<string, unknown>;
    return (
      typeof record.access_token === "string" &&
      record.access_token.length > 0 &&
      typeof record.refresh_token === "string"
    );
  },
  projectCredential: (ctx) =>
    projectCodexCliFile(
      {
        access: ctx.credential.access,
        expires: ctx.credential.expires,
        accountId: extractStringField(ctx.credential, "accountId", "account_id"),
        idToken: extractStringField(ctx.credential, "idToken", "id_token"), // secret-scan-ok: runtime OAuth field lookup
      },
      ctx,
    ),
};
