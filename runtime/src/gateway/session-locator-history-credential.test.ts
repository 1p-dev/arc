import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { HISTORY_READ_SERVICE_KEY_NAME, listApiKeys, resolveApiKeyByToken } from "./api-keys-store.js";
import { provisionHistoryReadServiceCredential } from "./session-locator-history-credential.js";

let directory = "";
let credentialPath = "";

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "session-locator-credential-"));
  credentialPath = path.join(directory, "state", "service-credentials", "reader.token");
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function readToken(): string {
  return readFileSync(credentialPath, "utf8").trim();
}

function reservedRows() {
  return listApiKeys().filter((record) => record.name === HISTORY_READ_SERVICE_KEY_NAME);
}

describe("session locator history credential", () => {
  it("creates a persistent least-privilege credential and reuses a proven file", () => {
    const first = provisionHistoryReadServiceCredential({ credentialPath });
    const firstToken = readToken(); // secret-scan-ok: generated test credential
    const second = provisionHistoryReadServiceCredential({ credentialPath });

    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, record: { id: first.record.id } });
    expect(readToken()).toBe(firstToken);
    expect(resolveApiKeyByToken(firstToken)).toMatchObject({
      id: first.record.id,
      scopes: ["history.read"],
    });
    expect(reservedRows()).toHaveLength(1);
    expect(readdirSync(path.dirname(credentialPath))).toEqual([path.basename(credentialPath)]);
    if (process.platform !== "win32") {
      expect(statSync(path.dirname(credentialPath)).mode & 0o777).toBe(0o700);
      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
    }
  });

  it("rotates the reserved row when the credential file cannot prove it", () => {
    const first = provisionHistoryReadServiceCredential({ credentialPath });
    const firstToken = readToken(); // secret-scan-ok: generated test credential
    writeFileSync(credentialPath, "ek_stale\n", "utf8"); // secret-scan-ok: inert fixture

    const repaired = provisionHistoryReadServiceCredential({ credentialPath });
    const repairedToken = readToken(); // secret-scan-ok: generated test credential

    expect(repaired.created).toBe(true);
    expect(repaired.record.id).not.toBe(first.record.id);
    expect(repairedToken).not.toBe(firstToken);
    expect(resolveApiKeyByToken(firstToken)).toBeNull();
    expect(resolveApiKeyByToken(repairedToken)).toMatchObject({ id: repaired.record.id });
    expect(reservedRows().filter((record) => record.revokedAt === null)).toHaveLength(1);
  });
});
