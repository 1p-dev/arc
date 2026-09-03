import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { ensureHistoryReadServiceApiKey, type ApiKeyRecord } from "./api-keys-store.js";

export const HISTORY_READ_SERVICE_CREDENTIAL_RELATIVE_PATH = path.join(
  "service-credentials",
  "search-indexer-history-read.token",
);

const MAX_CREDENTIAL_BYTES = 512;

export type HistoryReadServiceCredentialProvision = {
  created: boolean;
  path: string;
  record: ApiKeyRecord;
};

export function resolveHistoryReadServiceCredentialPath(stateDir = resolveStateDir()): string {
  return path.join(stateDir, HISTORY_READ_SERVICE_CREDENTIAL_RELATIVE_PATH);
}

/**
 * Reconcile the search indexer's persistent credential file with its dedicated
 * history.read row. A missing or unprovable file rotates only the reserved,
 * least-privilege row; broader same-name operator keys remain untouched.
 */
export function provisionHistoryReadServiceCredential(
  params: {
    credentialPath?: string;
  } = {},
): HistoryReadServiceCredentialProvision {
  const credentialPath = path.resolve(params.credentialPath ?? resolveHistoryReadServiceCredentialPath());
  const directory = path.dirname(credentialPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);

  const knownToken = readCredentialCandidate(credentialPath); // secret-scan-ok: local credential reference
  const provision = ensureHistoryReadServiceApiKey({
    ...(knownToken ? { knownToken } : {}),
    replaceUnproven: true,
  });
  const token = provision.token; // secret-scan-ok: generated or proven local credential
  if (!token) {
    throw new Error("history reader credential reconciliation returned no token");
  }

  if (knownToken !== token) {
    writeCredentialAtomic(credentialPath, token);
  } else {
    chmodSync(credentialPath, 0o600);
  }

  return {
    created: provision.created,
    path: credentialPath,
    record: provision.record,
  };
}

function readCredentialCandidate(credentialPath: string): string | undefined {
  try {
    const stat = lstatSync(credentialPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_CREDENTIAL_BYTES) {
      return undefined;
    }
    const token = readFileSync(credentialPath, "utf8").trim(); // secret-scan-ok: bounded credential file
    return token || undefined;
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

function writeCredentialAtomic(credentialPath: string, token: string): void {
  const temporaryPath = `${credentialPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(descriptor, `${token}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, credentialPath);
    chmodSync(credentialPath, 0o600);
  } catch (error) {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT",
  );
}
