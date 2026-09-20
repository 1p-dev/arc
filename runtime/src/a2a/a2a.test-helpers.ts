/**
 * The environment every A2A test needs, in one place.
 *
 * Four test files were each opening a temp directory, pointing `EASY_STATE_DIR`
 * and `EASY_CONFIG_PATH` at it, redirecting `easy.db`, writing an agents config
 * and unwinding all of it afterwards. That is one mechanism, so it is written
 * once: a second copy drifts, and the copy that drifts is the one where a test
 * quietly stops isolating and starts reading the developer's real state dir.
 *
 * `restart()` is the point of keeping the db path around: it closes the
 * connection and reopens the same FILE, which is the only honest way to test
 * that something survives a gateway restart.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { invalidateImportedAgentCache } from "../agents/policy/imported-agents.js";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { deriveDeviceIdFromPublicKey, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";

export type A2aTestEnvironment = {
  directory: string;
  dbPath: string;
  /** Write `agents.list` and drop the imported-agent cache so the next read sees it. */
  writeAgentsConfig: (agents: Array<Record<string, unknown>>) => void;
  /** Close and reopen the same database file, as a gateway restart would. */
  restart: () => void;
  dispose: () => void;
};

export function createA2aTestEnvironment(prefix = "a2a-"): A2aTestEnvironment {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(directory, "easy.db");
  const previousStateDir = process.env.EASY_STATE_DIR;
  const previousConfigPath = process.env.EASY_CONFIG_PATH;
  process.env.EASY_STATE_DIR = directory;
  process.env.EASY_CONFIG_PATH = path.join(directory, "easy.json");

  const writeAgentsConfig = (agents: Array<Record<string, unknown>>): void => {
    fs.writeFileSync(path.join(directory, "easy.json"), `${JSON.stringify({ agents: { list: agents } })}\n`);
    invalidateImportedAgentCache();
  };
  writeAgentsConfig([]);
  setEasyDbPathForTests(dbPath);

  return {
    directory,
    dbPath,
    writeAgentsConfig,
    restart: () => {
      closeEasyDb();
      setEasyDbPathForTests(dbPath);
    },
    dispose: () => {
      closeEasyDb();
      setEasyDbPathForTests(null);
      invalidateImportedAgentCache();
      if (previousStateDir === undefined) {
        delete process.env.EASY_STATE_DIR;
      } else {
        process.env.EASY_STATE_DIR = previousStateDir;
      }
      if (previousConfigPath === undefined) {
        delete process.env.EASY_CONFIG_PATH;
      } else {
        process.env.EASY_CONFIG_PATH = previousConfigPath;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

export type A2aTestKeys = {
  keyId: string;
  /** Raw Ed25519 public key, base64url, exactly as a peer row stores it. */
  publicKey: string;
  privateKeyPem: string;
};

/** A peer's key material, with the key id derived the way the store derives it. */
export function createA2aTestKeys(): A2aTestKeys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const keyId = deriveDeviceIdFromPublicKey(pem);
  if (!keyId) {
    throw new Error("could not derive a key id for the fixture");
  }
  return {
    keyId,
    publicKey: publicKeyRawBase64UrlFromPem(pem),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
