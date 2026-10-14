import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const matrixClientMock = vi.hoisted(() => vi.fn());

vi.mock("../sdk.js", () => ({
  MatrixClient: class {
    constructor(...args: unknown[]) {
      matrixClientMock(...args);
    }
  },
}));

vi.mock("./config.js", () => ({
  resolveValidatedMatrixHomeserverUrl: vi.fn(async (url: string) => url),
}));

vi.mock("./logging.js", () => ({
  ensureMatrixSdkLoggingConfigured: vi.fn(),
}));

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-create-client-"));

vi.mock("./storage.js", () => ({
  maybeMigrateLegacyStorage: vi.fn(async () => undefined),
  writeStorageMeta: vi.fn(),
  resolveMatrixStoragePaths: vi.fn(() => ({
    rootDir,
    accountKey: "default",
    tokenHash: "abc123",
    storagePath: path.join(rootDir, "bot-storage.json"),
    recoveryKeyPath: path.join(rootDir, "recovery-key.json"),
    idbSnapshotPath: path.join(rootDir, "crypto-idb-snapshot.json"),
  })),
}));

import { MATRIX_CRYPTO_DATABASE_PREFIX, createMatrixClient } from "./create-client.js";

afterEach(() => {
  matrixClientMock.mockReset();
});

afterAll(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe("createMatrixClient crypto store name", () => {
  it("opens the crypto stores under the held prefix, so keys stored before the rename still load (ruling 45)", async () => {
    // Literal on purpose: the name every existing snapshot files its stores under.
    expect(MATRIX_CRYPTO_DATABASE_PREFIX).toBe("openclaw-matrix-");
    await createMatrixClient({
      homeserver: "https://matrix.example.org",
      userId: "@bot:example.org",
      accessToken: "tok",
      encryption: true,
    });
    expect(matrixClientMock).toHaveBeenCalledTimes(1);
    const opts = matrixClientMock.mock.calls[0]?.[4] as { cryptoDatabasePrefix?: string };
    expect(opts.cryptoDatabasePrefix).toBe("openclaw-matrix-default-abc123");
  });
});
