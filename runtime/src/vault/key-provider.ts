import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readPlayerOneEnv, requirePlayerOneEnvAlias } from "../canon/env-names.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/** The vault's operator-supplied environment names, from the canon table. */
const PLAYER_ONE_VAULT_KEY_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY");
const PLAYER_ONE_VAULT_KEY_ID_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY_ID");
const PLAYER_ONE_VAULT_ALLOW_ENV_KEY_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_ALLOW_ENV_KEY");
const PLAYER_ONE_VAULT_KEY_FILE_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY_FILE");
const PLAYER_ONE_VAULT_AUTO_INIT_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_AUTO_INIT");

const WRAPPING_ALGORITHM = "aes-256-gcm-v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KEY_FILE_BYTES = 64 * 1024;
const DEFAULT_KEY_RING_DIRECTORY = "vault-keys";
const DEFAULT_KEY_RING_FILENAME = "keyring.json";

export type VaultProtectionTier = "external" | "mounted-file" | "environment" | "memory";

export interface VaultWrappedKey {
  provider: string;
  keyId: string;
  algorithm: string;
  data: Buffer;
}

/**
 * Key providers own the boundary between vault ciphertext and the independent
 * key-encryption key. Remote KMS adapters can implement this interface without
 * returning their key material to the vault store.
 */
export interface VaultKeyProvider {
  readonly name: string;
  readonly protection: VaultProtectionTier;
  getActiveKeyId(): Promise<string>;
  wrapKey(plaintext: Uint8Array, authenticatedContext: string): Promise<VaultWrappedKey>;
  unwrapKey(wrapped: VaultWrappedKey, authenticatedContext: string): Promise<Buffer>;
  dispose?(): void;
}

type StaticVaultKeyProviderOptions = {
  activeKeyId: string;
  keys: Record<string, Uint8Array>;
  protection: Exclude<VaultProtectionTier, "external">;
  name?: string;
  acceptedProviderNames?: string[];
};

export class StaticVaultKeyProvider implements VaultKeyProvider {
  readonly name: string;
  readonly protection: Exclude<VaultProtectionTier, "external">;
  readonly #activeKeyId: string;
  readonly #keys: Map<string, Buffer>;
  readonly #acceptedProviderNames: Set<string>;

  constructor(options: StaticVaultKeyProviderOptions) {
    const activeKeyId = options.activeKeyId.trim();
    if (!activeKeyId) {
      throw new Error("Vault active key ID is required");
    }
    this.#keys = new Map(
      Object.entries(options.keys).map(([keyId, value]) => {
        const normalizedId = keyId.trim();
        if (!normalizedId) {
          throw new Error("Vault key IDs must not be empty");
        }
        const key = Buffer.from(value);
        if (key.length !== KEY_BYTES) {
          throw new Error(`Vault key ${normalizedId} must be ${KEY_BYTES} bytes`);
        }
        return [normalizedId, key] as const;
      }),
    );
    if (!this.#keys.has(activeKeyId)) {
      throw new Error(`Vault active key ${activeKeyId} is absent from the key ring`);
    }
    this.#activeKeyId = activeKeyId;
    this.protection = options.protection;
    this.name = options.name ?? "static-key-ring";
    this.#acceptedProviderNames = new Set([this.name, ...(options.acceptedProviderNames ?? [])]);
  }

  async getActiveKeyId(): Promise<string> {
    return this.#activeKeyId;
  }

  async wrapKey(plaintext: Uint8Array, authenticatedContext: string): Promise<VaultWrappedKey> {
    const key = this.#keys.get(this.#activeKeyId);
    if (!key) {
      throw new Error(`Vault active key ${this.#activeKeyId} is unavailable`);
    }
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(authenticatedContext, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      provider: this.name,
      keyId: this.#activeKeyId,
      algorithm: WRAPPING_ALGORITHM,
      data: Buffer.concat([nonce, tag, ciphertext]),
    };
  }

  async unwrapKey(wrapped: VaultWrappedKey, authenticatedContext: string): Promise<Buffer> {
    if (!this.#acceptedProviderNames.has(wrapped.provider)) {
      throw new Error(`Vault key provider ${wrapped.provider} is unavailable`);
    }
    if (wrapped.algorithm !== WRAPPING_ALGORITHM) {
      throw new Error(`Unsupported vault wrapping algorithm: ${wrapped.algorithm}`);
    }
    const key = this.#keys.get(wrapped.keyId);
    if (!key) {
      throw new Error(`Vault wrapping key ${wrapped.keyId} is unavailable`);
    }
    if (wrapped.data.length <= NONCE_BYTES + TAG_BYTES) {
      throw new Error("Invalid wrapped vault key envelope");
    }
    const nonce = wrapped.data.subarray(0, NONCE_BYTES);
    const tag = wrapped.data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
    const ciphertext = wrapped.data.subarray(NONCE_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(authenticatedContext, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  dispose(): void {
    for (const key of this.#keys.values()) {
      key.fill(0);
    }
    this.#keys.clear();
  }
}

type MountedKeyRing = {
  version: 1;
  activeKeyId: string;
  keys: Record<string, string>;
};

type LoadVaultKeyProviderOptions = {
  stateDir?: string;
  vaultDbPath?: string;
};

export function resolveDefaultVaultKeyRingPath(stateDir = resolveStateDir()): string {
  return path.join(stateDir, DEFAULT_KEY_RING_DIRECTORY, DEFAULT_KEY_RING_FILENAME);
}

function decodeBase64UrlKey(value: string, label: string): Buffer {
  const encoded = value.trim();
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) {
    throw new Error(`${label} must be base64url encoded`);
  }
  const decoded = Buffer.from(encoded, "base64url");
  if (decoded.length !== KEY_BYTES) {
    throw new Error(`${label} must decode to ${KEY_BYTES} bytes`);
  }
  return decoded;
}

const log = createSubsystemLogger("vault");

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

type VaultKeyRingPermissionFacts = {
  filePath: string;
  fileMode: number;
  fileUid: number;
  parentPath: string;
  parentMode: number;
  processUid: number | undefined;
};

/**
 * Names every permission problem on the mounted key ring, with the observed
 * state and the exact remedy — including the ACL case a bare mode reader
 * misses. Pure so the messages are testable; the caller logs each line at
 * ERROR and loads the key anyway (see the operator ruling at the call site).
 */
export function auditVaultKeyRingPermissions(facts: VaultKeyRingPermissionFacts): string[] {
  const problems: string[] = [];
  if ((facts.fileMode & 0o077) !== 0) {
    problems.push(
      `Vault key file permissions should exclude group and other users: ` +
        `${facts.filePath} is mode ${formatMode(facts.fileMode)}. The key was loaded ` +
        `anyway so this instance keeps serving. Fix: chmod 600 ${facts.filePath} — and ` +
        `if ls -l shows a trailing '+', an ACL grants the extra access; clear it with: ` +
        `setfacl -b ${facts.filePath}`,
    );
  }
  if (facts.processUid !== undefined && facts.fileUid !== facts.processUid) {
    problems.push(
      `Vault key file should be owned by the gateway user: ${facts.filePath} is owned ` +
        `by uid ${facts.fileUid}, the gateway runs as uid ${facts.processUid}. The key ` +
        `was loaded anyway so this instance keeps serving. ` +
        `Fix: chown ${facts.processUid} ${facts.filePath}`,
    );
  }
  if ((facts.parentMode & 0o022) !== 0) {
    problems.push(
      `Vault key directory should not be group or world writable: ${facts.parentPath} ` +
        `is mode ${formatMode(facts.parentMode)}. The key was loaded anyway so this ` +
        `instance keeps serving. Fix: chmod 700 ${facts.parentPath} (or at least ` +
        `g-w,o-w); a trailing '+' in ls -ld means an ACL grants the write — clear it ` +
        `with: setfacl -b ${facts.parentPath}`,
    );
  }
  return problems;
}

function parseMountedKeyRing(filePath: string): MountedKeyRing {
  const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW);
  const descriptor = fs.openSync(filePath, flags);
  let content: string;
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error("Vault key path must identify one regular file");
    }
    if (process.platform !== "win32") {
      // Permission problems are reported as ERRORS but do NOT refuse the key.
      // The vault must load — an
      // instance with a loud error beats an instance with no vault or no
      // runtime. Integrity conditions (symlink, hard links, format, size)
      // stay fatal.
      const parentPath = path.dirname(filePath);
      const problems = auditVaultKeyRingPermissions({
        filePath,
        fileMode: stat.mode,
        fileUid: stat.uid,
        parentPath,
        parentMode: fs.statSync(parentPath).mode,
        processUid: typeof process.getuid === "function" ? process.getuid() : undefined,
      });
      for (const problem of problems) {
        log.error(problem);
      }
    }
    if (stat.size > MAX_KEY_FILE_BYTES) {
      throw new Error("Vault key file is too large");
    }
    content = fs.readFileSync(descriptor, "utf8");
  } finally {
    fs.closeSync(descriptor);
  }
  const parsed = JSON.parse(content) as Partial<MountedKeyRing>;
  if (parsed.version !== 1 || typeof parsed.activeKeyId !== "string") {
    throw new Error("Unsupported vault key file format");
  }
  if (!parsed.keys || typeof parsed.keys !== "object" || Array.isArray(parsed.keys)) {
    throw new Error("Vault key file has no key ring");
  }
  return parsed as MountedKeyRing;
}

/** Create an owner-only versioned key ring without ever placing the KEK in an environment value. */
export function initializeVaultKeyRingFile(filePath: string): boolean {
  if (fs.existsSync(filePath)) {
    return false;
  }
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const parent = fs.statSync(directory);
    if ((parent.mode & 0o022) !== 0) {
      throw new Error("Vault key directory must not be group or world writable");
    }
  }
  const keyId = `local-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const encodedKey = randomBytes(KEY_BYTES).toString("base64url");
  const content = `${JSON.stringify(
    {
      version: 1,
      activeKeyId: keyId,
      keys: { [keyId]: encodedKey },
    } satisfies MountedKeyRing,
    null,
    2,
  )}\n`;
  const temporaryPath = `${filePath}.init-${process.pid}-${randomBytes(6).toString("hex")}`;
  const descriptor = fs.openSync(temporaryPath, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, content, "utf8");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.linkSync(temporaryPath, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  } finally {
    fs.unlinkSync(temporaryPath);
  }
  return true;
}

/**
 * Prefer an operator-supplied provider, then create an owner-only local key ring
 * for a new vault. Existing ciphertext without its key always remains locked.
 */
export function loadVaultKeyProviderFromEnvironment(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: LoadVaultKeyProviderOptions = {},
): VaultKeyProvider | undefined {
  // Every name in this block is a canon pair, so every read goes through
  // `readEasyEnv`: the Easy spelling wins, the OpenClaw spelling still answers
  // (with the once-per-boot deprecation notice), and neither spelling is
  // restated anywhere but the canon table. A bare `env.PLAYER_ONE_*` read here would
  // only work for `process.env` after the boot-time alias mapping had run, and
  // would silently miss the legacy spelling in the env objects this function is
  // called with directly.
  const vaultEnv = env as NodeJS.ProcessEnv;
  const explicitFilePath = readPlayerOneEnv(vaultEnv, PLAYER_ONE_VAULT_KEY_FILE_ENV);
  const encodedKey = readPlayerOneEnv(vaultEnv, PLAYER_ONE_VAULT_KEY_ENV);
  if (!explicitFilePath && encodedKey && readPlayerOneEnv(vaultEnv, PLAYER_ONE_VAULT_ALLOW_ENV_KEY_ENV) === "1") {
    const keyId = readPlayerOneEnv(vaultEnv, PLAYER_ONE_VAULT_KEY_ID_ENV) || "environment-v1";
    return new StaticVaultKeyProvider({
      activeKeyId: keyId,
      keys: { [keyId]: decodeBase64UrlKey(encodedKey, PLAYER_ONE_VAULT_KEY_ENV.easy) },
      protection: "environment",
      name: "environment-key-ring",
    });
  }

  const stateDir = options.stateDir ?? resolveStateDir(env as NodeJS.ProcessEnv);
  const vaultDbPath = options.vaultDbPath ?? path.join(stateDir, "vault.db");
  const filePath = explicitFilePath || resolveDefaultVaultKeyRingPath(stateDir);
  if (!fs.existsSync(filePath)) {
    const autoInitEnabled = readPlayerOneEnv(vaultEnv, PLAYER_ONE_VAULT_AUTO_INIT_ENV) !== "0";
    if (!autoInitEnabled || fs.existsSync(vaultDbPath)) {
      return undefined;
    }
    initializeVaultKeyRingFile(filePath);
  }

  const keyRing = parseMountedKeyRing(filePath);
  return new StaticVaultKeyProvider({
    activeKeyId: keyRing.activeKeyId,
    keys: Object.fromEntries(
      Object.entries(keyRing.keys).map(([keyId, value]) => [keyId, decodeBase64UrlKey(value, `Vault key ${keyId}`)]),
    ),
    protection: "mounted-file",
    name: "mounted-key-ring",
    acceptedProviderNames: ["environment-key-ring"],
  });
}
