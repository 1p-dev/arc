import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EmailChannelConfigSchema } from "./config-schema.js";
import type { EmailChannelConfig, ResolvedEmailAccount, SecretRef } from "./types.js";

const execFileAsync = promisify(execFile);

export class SecretResolutionError extends Error {
  readonly source: SecretRef["type"];

  constructor(ref: SecretRef, _reason: string) {
    // This error reaches channel status and gateway logs. Never include an
    // environment name, file path, exec command, or provider output here.
    super("Email credentials could not be resolved. Check the configured secret, then save the account to retry.");
    this.name = "SecretResolutionError";
    this.source = ref.type;
  }
}

export async function resolveSecret(ref: SecretRef): Promise<string> {
  if (ref.type === "env") {
    const value = process.env[ref.name];
    if (value == null || value === "") {
      throw new SecretResolutionError(ref, "environment variable not set or empty");
    }
    return value;
  }
  if (ref.type === "file") {
    try {
      const raw = await readFile(ref.path, "utf8");
      const trimmed = raw.replace(/[\r\n]+$/, "");
      if (trimmed === "") {
        throw new SecretResolutionError(ref, "file is empty");
      }
      return trimmed;
    } catch (err) {
      if (err instanceof SecretResolutionError) throw err;
      throw new SecretResolutionError(ref, (err as Error).message);
    }
  }
  // exec
  try {
    const timeoutMs = ref.timeoutMs ?? 5000;
    // Split command by whitespace; callers needing complex quoting should use type=file.
    const parts = ref.cmd.split(/\s+/).filter(Boolean);
    const [cmd, ...args] = parts;
    if (!cmd) throw new SecretResolutionError(ref, "empty command");
    const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs, encoding: "utf8" });
    const trimmed = stdout.replace(/[\r\n]+$/, "");
    if (trimmed === "") {
      throw new SecretResolutionError(ref, "command produced empty output");
    }
    return trimmed;
  } catch (err) {
    if (err instanceof SecretResolutionError) throw err;
    throw new SecretResolutionError(ref, (err as Error).message);
  }
}

export function parseEmailChannelConfig(raw: unknown): EmailChannelConfig {
  return EmailChannelConfigSchema.parse(raw);
}

export async function resolveAccount(
  cfg: EmailChannelConfig,
  accountId: string,
): Promise<ResolvedEmailAccount> {
  const account = cfg.accounts[accountId];
  if (!account) {
    throw new Error(`email account not found: ${accountId}`);
  }
  const inboundPassRef =
    account.inbound?.mode === "imap" ? account.inbound.imap.pass : null;
  const outboundPassRef = account.outbound.smtp.pass;

  // Resolve both in parallel; inbound may be absent for webhook mode (phase 2).
  const [inboundPass, outboundPass] = await Promise.all([
    inboundPassRef ? resolveSecret(inboundPassRef) : Promise.resolve(""),
    resolveSecret(outboundPassRef),
  ]);

  return {
    accountId,
    address: account.address,
    displayName: account.displayName,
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

export function normaliseAddress(
  raw: string,
  opts: { preserveSubaddress?: boolean } = {},
): string {
  const trimmed = raw.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex === -1) return trimmed;
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const cleanedLocal = opts.preserveSubaddress ? local : local.split("+")[0]!;
  return `${cleanedLocal}@${domain}`;
}
