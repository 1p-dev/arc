import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { EmailAccountConfigSchema, EmailChannelConfigSchema, EmailChannelShellSchema } from "./config-schema.js";
import type { EmailChannelConfig, ResolvedEmailAccount, SecretInput, SecretRef } from "./types.js";

const execFileAsync = promisify(execFile);

export class SecretResolutionError extends Error {
  readonly source: SecretRef["type"] | "resolved" | "gateway";

  constructor(source: SecretRef["type"] | "resolved" | "gateway", _reason: string) {
    // This error reaches channel status and gateway logs. Never include an
    // environment name, file path, exec command, or provider output here.
    super("Email credentials could not be resolved. Check the configured secret, then save the account to retry.");
    this.name = "SecretResolutionError";
    this.source = source;
  }
}

export async function resolveSecret(ref: SecretInput): Promise<string> {
  if (typeof ref === "string") {
    // The gateway snapshot resolves canonical refs (vault included) into
    // plaintext before this plugin sees the config. An empty string is the
    // gateway's disabled-credential placeholder for an unavailable secret.
    if (ref === "") {
      throw new SecretResolutionError("resolved", "gateway disabled an unavailable credential");
    }
    return ref;
  }
  if ("source" in ref) {
    // A canonical ref that reached this plugin unresolved: the gateway is the
    // only component that can materialize it (vault especially), so surface
    // the safe credential error for this account rather than guessing.
    throw new SecretResolutionError("gateway", "canonical secret ref was not resolved by the gateway");
  }
  if (ref.type === "env") {
    const value = process.env[ref.name];
    if (value == null || value === "") {
      throw new SecretResolutionError(ref.type, "environment variable not set or empty");
    }
    return value;
  }
  if (ref.type === "file") {
    try {
      const raw = await readFile(ref.path, "utf8");
      const trimmed = raw.replace(/[\r\n]+$/, "");
      if (trimmed === "") {
        throw new SecretResolutionError(ref.type, "file is empty");
      }
      return trimmed;
    } catch (err) {
      if (err instanceof SecretResolutionError) throw err;
      throw new SecretResolutionError(ref.type, (err as Error).message);
    }
  }
  // exec
  try {
    const timeoutMs = ref.timeoutMs ?? 5000;
    // Split command by whitespace; callers needing complex quoting should use type=file.
    const parts = ref.cmd.split(/\s+/).filter(Boolean);
    const [cmd, ...args] = parts;
    if (!cmd) throw new SecretResolutionError(ref.type, "empty command");
    const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs, encoding: "utf8" });
    const trimmed = stdout.replace(/[\r\n]+$/, "");
    if (trimmed === "") {
      throw new SecretResolutionError(ref.type, "command produced empty output");
    }
    return trimmed;
  } catch (err) {
    if (err instanceof SecretResolutionError) throw err;
    throw new SecretResolutionError(ref.type, (err as Error).message);
  }
}

export function parseEmailChannelConfig(raw: unknown): EmailChannelConfig {
  return EmailChannelConfigSchema.parse(raw);
}

export type LenientEmailChannelConfig = {
  config: EmailChannelConfig;
  /**
   * Accounts excluded from `config.accounts` because their own shape failed
   * validation. Keyed by account id; carries the address when the raw record
   * still had a readable one, so status surfaces can label the account.
   */
  invalidAccounts: Record<string, { address?: string }>;
};

/**
 * Parse the channel config, degrading per account instead of per channel:
 * a bad account is excluded and reported in `invalidAccounts` while every
 * valid account keeps working (#501). Throws only when the channel-level
 * shape itself is broken.
 */
export function parseEmailChannelConfigLenient(raw: unknown): LenientEmailChannelConfig {
  const full = EmailChannelConfigSchema.safeParse(raw);
  if (full.success) {
    return { config: full.data, invalidAccounts: {} };
  }
  const shell = EmailChannelShellSchema.safeParse(raw);
  if (!shell.success) {
    throw full.error;
  }
  const accounts: EmailChannelConfig["accounts"] = {};
  const invalidAccounts: LenientEmailChannelConfig["invalidAccounts"] = {};
  for (const [accountId, rawAccount] of Object.entries(shell.data.accounts)) {
    const parsed = EmailAccountConfigSchema.safeParse(rawAccount);
    if (parsed.success) {
      accounts[accountId] = parsed.data;
      continue;
    }
    const address =
      typeof rawAccount === "object" &&
      rawAccount !== null &&
      "address" in rawAccount &&
      typeof (rawAccount as { address: unknown }).address === "string"
        ? (rawAccount as { address: string }).address
        : undefined;
    invalidAccounts[accountId] = address === undefined ? {} : { address };
  }
  return {
    config: { ...(shell.data.defaultAccount ? { defaultAccount: shell.data.defaultAccount } : {}), accounts },
    invalidAccounts,
  };
}

export async function resolveAccount(cfg: EmailChannelConfig, accountId: string): Promise<ResolvedEmailAccount> {
  const account = cfg.accounts[accountId];
  if (!account) {
    throw new Error(`email account not found: ${accountId}`);
  }
  // An oauth2 account has no password to resolve: the host asks the gateway
  // for a token when the account signs in. The schema guarantees the pass
  // slots for password mode; the fallback below only satisfies the types.
  const usesPassword = account.auth.mode === "password"; // secret-scan-ok: the mode name, not a value
  const inboundPassRef = usesPassword && account.inbound?.mode === "imap" ? account.inbound.imap.pass : null;
  const outboundPassRef = usesPassword ? (account.outbound.smtp?.pass ?? null) : null;

  // Resolve both in parallel; inbound may be absent for webhook mode (phase 2).
  // != null, not truthiness: an empty-string pass is the gateway's
  // disabled-credential placeholder and must fail resolution cleanly rather
  // than dial IMAP with a blank password.
  const [inboundPass, outboundPass] = await Promise.all([
    inboundPassRef != null ? resolveSecret(inboundPassRef) : Promise.resolve(""),
    outboundPassRef != null ? resolveSecret(outboundPassRef) : Promise.resolve(""),
  ]);

  return {
    accountId,
    address: account.address,
    displayName: account.displayName,
    auth: account.auth,
    inbound: account.inbound,
    outbound: account.outbound,
    quoteStrip: account.quoteStrip,
    filters: account.filters,
    bounce: account.bounce,
    preserveSubaddress: account.preserveSubaddress,
    resolvedSecrets: { inboundPass, outboundPass },
  };
}

export function listAccountIds(cfg: EmailChannelConfig): string[] {
  return Object.keys(cfg.accounts);
}

export function resolveDefaultAccountId(cfg: EmailChannelConfig): string {
  if (cfg.defaultAccount && cfg.accounts[cfg.defaultAccount]) {
    return cfg.defaultAccount;
  }
  const ids = listAccountIds(cfg);
  if (ids.length === 0) {
    throw new Error("no email accounts configured");
  }
  return ids[0]!;
}

export function normaliseAddress(raw: string, opts: { preserveSubaddress?: boolean } = {}): string {
  const trimmed = raw.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex === -1) return trimmed;
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const cleanedLocal = opts.preserveSubaddress ? local : local.split("+")[0]!;
  return `${cleanedLocal}@${domain}`;
}
