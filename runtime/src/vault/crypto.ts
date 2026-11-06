import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { VAULT_RECORD_CONTEXT_LABEL } from "../canon/legacy-names.js";
import type { VaultKeyProvider, VaultWrappedKey } from "./key-provider.js";

const PAYLOAD_ALGORITHM = "aes-256-gcm-v1";
const DATA_KEY_BYTES = 32;
const NONCE_BYTES = 12;

export interface VaultRecordContext {
  vaultId: string;
  recordType: "item" | "system";
  recordId: string;
  version: number;
}

export interface EncryptedVaultRecord {
  algorithm: string;
  nonce: Buffer;
  authenticationTag: Buffer;
  ciphertext: Buffer;
  wrappedKey: VaultWrappedKey;
}

/**
 * Stored format: the label at the head of every vault record's AES-GCM
 * associated data and of the context its data key is wrapped under
 * (`key-provider.ts`). Every row of `vault_versions` and
 * `vault_system_secrets` is authenticated against these exact bytes, so the
 * label keeps the spelling it was first written with for good (operator ruling
 * 45, private-repo/1p/plans/rename-player-one/PLAN.md). Declared in `canon/legacy-names.ts`;
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { VAULT_RECORD_CONTEXT_LABEL };

function contextString(context: VaultRecordContext, purpose: "payload" | "data-key"): string {
  return JSON.stringify([
    VAULT_RECORD_CONTEXT_LABEL,
    1,
    context.vaultId,
    context.recordType,
    context.recordId,
    context.version,
    purpose,
  ]);
}

export async function encryptVaultRecord(params: {
  context: VaultRecordContext;
  plaintext: Uint8Array;
  keyProvider: VaultKeyProvider;
}): Promise<EncryptedVaultRecord> {
  const dataKey = randomBytes(DATA_KEY_BYTES);
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce);
    cipher.setAAD(Buffer.from(contextString(params.context, "payload"), "utf8"));
    const ciphertext = Buffer.concat([cipher.update(params.plaintext), cipher.final()]);
    const authenticationTag = cipher.getAuthTag();
    const wrappedKey = await params.keyProvider.wrapKey(dataKey, contextString(params.context, "data-key"));
    return { algorithm: PAYLOAD_ALGORITHM, nonce, authenticationTag, ciphertext, wrappedKey };
  } finally {
    dataKey.fill(0);
  }
}

export async function decryptVaultRecord(params: {
  context: VaultRecordContext;
  encrypted: EncryptedVaultRecord;
  keyProvider: VaultKeyProvider;
}): Promise<Buffer> {
  if (params.encrypted.algorithm !== PAYLOAD_ALGORITHM) {
    throw new Error(`Unsupported vault payload algorithm: ${params.encrypted.algorithm}`);
  }
  const dataKey = await params.keyProvider.unwrapKey(
    params.encrypted.wrappedKey,
    contextString(params.context, "data-key"),
  );
  try {
    if (dataKey.length !== DATA_KEY_BYTES) {
      throw new Error("Vault data key has an invalid length");
    }
    const decipher = createDecipheriv("aes-256-gcm", dataKey, params.encrypted.nonce);
    decipher.setAAD(Buffer.from(contextString(params.context, "payload"), "utf8"));
    decipher.setAuthTag(params.encrypted.authenticationTag);
    return Buffer.concat([decipher.update(params.encrypted.ciphertext), decipher.final()]);
  } finally {
    dataKey.fill(0);
  }
}

export async function rewrapVaultRecordKey(params: {
  context: VaultRecordContext;
  wrappedKey: VaultWrappedKey;
  keyProvider: VaultKeyProvider;
}): Promise<VaultWrappedKey> {
  const dataKey = await params.keyProvider.unwrapKey(params.wrappedKey, contextString(params.context, "data-key"));
  try {
    if (dataKey.length !== DATA_KEY_BYTES) {
      throw new Error("Vault data key has an invalid length");
    }
    return await params.keyProvider.wrapKey(dataKey, contextString(params.context, "data-key"));
  } finally {
    dataKey.fill(0);
  }
}
