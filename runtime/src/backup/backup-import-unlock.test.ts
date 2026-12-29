// `backup.import.unlock` (import-unlock.ts): the passphrase is checked against a
// part's header, refused quickly when wrong, held in memory for that import only
// and never written to the audit.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { formatPartFileName } from "./full-contracts.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import { openStagedPartZip, PartLockedError } from "./import-archive.js";
import {
  forgetImportUnlock,
  importPartUnlocker,
  isImportUnlocked,
  openEncryptedStagedPart,
  unlockImport,
} from "./import-unlock.js";
import { BackupPassphrase, createAgeEncryptStream, readAgeHeaderBase64 } from "./part-encryption.js";

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock("./audit.js", () => ({ writeAudit, listAudit: () => [] }));
// The staging owner (lane 3's import-staging.ts), pointed at this test's folder.
const staged = vi.hoisted(() => ({ dir: "", refreshStagedImport: vi.fn(async () => undefined) }));
vi.mock("./import-staging.js", async () => {
  const { readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { formatPartFileName, parsePartFileName } = await import("./full-contracts.js");
  return {
    listStagedPartPaths: () =>
      readdirSync(staged.dir).flatMap((name) => {
        const parsed = parsePartFileName(name);
        return parsed && name === formatPartFileName(parsed.exportId, parsed.partNumber, parsed.encrypted)
          ? [{ partNumber: parsed.partNumber, path: join(staged.dir, name) }]
          : [];
      }),
    refreshStagedImport: staged.refreshStagedImport,
  };
});
// A pull's listing, as lane 6's store holds it (move/readers.ts).
const pullHeaders = vi.hoisted(() => new Map<string, string>());
vi.mock("./move/readers.js", () => ({
  pullAgeHeaderBase64: (importId: string) => pullHeaders.get(importId) ?? null,
}));
vi.mock("./registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry.js")>()),
  getImport: (id: string) => (id.startsWith("import") ? { id } : undefined),
}));

const PASSPHRASE = "unlock canary passphrase 77"; // secret-scan-ok: test passphrase
/** A passphrase that opens only a header made for it, never the import's parts. */
const OTHER_PASSPHRASE = "some other passphrase 88"; // secret-scan-ok: test passphrase
const EXPORT_ID = "abc123";

async function writeEncryptedPart(dir: string, partNumber: number, passphrase = PASSPHRASE): Promise<string> {
  const file = path.join(dir, formatPartFileName(EXPORT_ID, partNumber, true));
  const archive = archiver("zip");
  const done = pipeline(
    archive,
    await createAgeEncryptStream(BackupPassphrase.from(passphrase), { logN: 10 }),
    createWriteStream(file),
  );
  archive.append(Buffer.from(`part ${partNumber}`), { name: "part.json" });
  await archive.finalize();
  await done;
  return file;
}

describe("unlocking an encrypted import", () => {
  let root: string;
  let staging: string;
  let importId: string;
  let counter = 0;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "backup-unlock-"));
    staging = path.join(root, "staging");
    mkdirSync(staging);
    staged.dir = staging;
    staged.refreshStagedImport.mockClear();
    counter += 1;
    importId = `import${counter}${Date.now().toString(36)}`;
    writeAudit.mockClear();
  });

  afterEach(() => {
    forgetImportUnlock(importId);
    rmSync(root, { recursive: true, force: true });
  });

  const unlock = (passphrase: unknown, extra: { ageHeaderBase64?: unknown } = {}) =>
    unlockImport({ importId, passphrase, actor: "operator", ...extra });

  it("refuses a wrong passphrase against a staged part and keeps nothing", async () => {
    const part = await writeEncryptedPart(staging, 1);
    await expect(unlock("not the passphrase")).resolves.toEqual({ ok: false, refusal: "wrong_passphrase" });
    expect(isImportUnlocked(importId)).toBe(false);
    await expect(importPartUnlocker(importId)({} as never)).rejects.toMatchObject({ code: "passphrase_required" });
    // The staging dispatcher's own locked-part error, with its code.
    await expect(openEncryptedStagedPart(part, importId)).rejects.toMatchObject({ code: "passphrase_required" });
    await expect(openEncryptedStagedPart(part, importId)).rejects.toBeInstanceOf(PartLockedError);
    expect(staged.refreshStagedImport).not.toHaveBeenCalled();
  });

  it("holds the right passphrase for this import only, opens its parts in place, and forgets it", async () => {
    const part1 = await writeEncryptedPart(staging, 1);
    const part2 = await writeEncryptedPart(staging, 2);
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: true });
    expect(isImportUnlocked(importId)).toBe(true);
    expect(isImportUnlocked(`${importId}other`)).toBe(false);
    // The import then reads its manifest from the staged parts.
    expect(staged.refreshStagedImport).toHaveBeenCalledWith(importId);
    // Every staged part opens through the staging owner's one dispatcher.
    const dispatched = await openStagedPartZip(part1, importId);
    expect(dispatched.autoClose).toBe(false);
    dispatched.close();

    for (const [file, text] of [
      [part1, "part 1"],
      [part2, "part 2"],
    ] as const) {
      const zip = await openEncryptedStagedPart(file, importId);
      // Lazy and not auto-closed, like a plain staged part: the caller closes it.
      expect(zip.autoClose).toBe(false);
      const content = await new Promise<string>((resolve, reject) => {
        zip.on("entry", (entry) =>
          zip.openReadStream(entry, (error, stream) => {
            if (error || !stream) {
              reject(error);
              return;
            }
            const chunks: Buffer[] = [];
            stream.on("data", (chunk: Buffer) => chunks.push(chunk));
            stream.on("end", () => {
              zip.close();
              resolve(Buffer.concat(chunks).toString());
            });
          }),
        );
        zip.readEntry();
      });
      expect(content).toBe(text);
    }

    forgetImportUnlock(importId);
    expect(isImportUnlocked(importId)).toBe(false);
    await expect(openEncryptedStagedPart(part1, importId)).rejects.toMatchObject({ code: "passphrase_required" });
  });

  it("checks against the move listing's header before any part has arrived", async () => {
    const elsewhere = path.join(root, "source");
    mkdirSync(elsewhere);
    const header = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 1));
    await expect(unlock("wrong one entirely", { ageHeaderBase64: header })).resolves.toEqual({
      ok: false,
      refusal: "wrong_passphrase",
    });
    await expect(unlock(PASSPHRASE, { ageHeaderBase64: header })).resolves.toEqual({ ok: true });
  });

  it("checks against a pull's listing when the import is a pull and nothing is staged", async () => {
    const elsewhere = path.join(root, "source");
    mkdirSync(elsewhere);
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: false, refusal: "no_part" });
    pullHeaders.set(importId, await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 1)));
    try {
      await expect(unlock("wrong one entirely")).resolves.toEqual({ ok: false, refusal: "wrong_passphrase" });
      await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: true });
      expect(isImportUnlocked(importId)).toBe(true);
    } finally {
      pullHeaders.delete(importId);
    }
  });

  it("says what is missing when there is nothing to check against", async () => {
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: false, refusal: "no_part" });
    writeFileSync(path.join(staging, formatPartFileName(EXPORT_ID, 1, false)), "PK plain part");
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: false, refusal: "not_encrypted" });
    await expect(unlock(PASSPHRASE, { ageHeaderBase64: Buffer.from("PK plain").toString("base64") })).resolves.toEqual({
      ok: false,
      refusal: "not_encrypted",
    });
  });

  it("refuses malformed requests before deriving a key", async () => {
    await writeEncryptedPart(staging, 1);
    await expect(unlock("")).resolves.toEqual({ ok: false, refusal: "passphrase_required" });
    await expect(unlock(undefined)).resolves.toEqual({ ok: false, refusal: "passphrase_required" });
    await expect(unlockImport({ importId: "../etc", passphrase: PASSPHRASE, actor: "operator" })).resolves.toEqual({
      ok: false,
      refusal: "invalid_request",
    });
    await expect(unlock(PASSPHRASE, { ageHeaderBase64: 42 })).resolves.toEqual({
      ok: false,
      refusal: "invalid_request",
    });
  });

  it("stops guessing after ten wrong passphrases", async () => {
    await writeEncryptedPart(staging, 1);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(unlock(`guess number ${attempt}`)).resolves.toMatchObject({ refusal: "wrong_passphrase" });
    }
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: false, refusal: "too_many_attempts" });
  });

  it("counts attempts sent in parallel before any key is derived", async () => {
    await writeEncryptedPart(staging, 1);
    const burst = await Promise.all(Array.from({ length: 25 }, (_, attempt) => unlock(`parallel guess ${attempt}`)));
    expect(burst.filter((result) => !result.ok && result.refusal === "wrong_passphrase")).toHaveLength(10);
    expect(burst.filter((result) => !result.ok && result.refusal === "too_many_attempts")).toHaveLength(15);
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: false, refusal: "too_many_attempts" });
  });

  it("checks against a staged part or a pull's header, whatever header the caller sends", async () => {
    const elsewhere = path.join(root, "source");
    mkdirSync(elsewhere);
    const otherHeader = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 9, OTHER_PASSPHRASE));
    // A pull's header before any part arrives.
    pullHeaders.set(importId, await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 1)));
    try {
      await expect(unlock(OTHER_PASSPHRASE, { ageHeaderBase64: otherHeader })).resolves.toEqual({
        ok: false,
        refusal: "wrong_passphrase",
      });
    } finally {
      pullHeaders.delete(importId);
    }
    // A staged part.
    await writeEncryptedPart(staging, 1);
    await expect(unlock(OTHER_PASSPHRASE, { ageHeaderBase64: otherHeader })).resolves.toEqual({
      ok: false,
      refusal: "wrong_passphrase",
    });
    expect(isImportUnlocked(importId)).toBe(false);
  });

  it("never clears the wrong-passphrase count on a header the caller sent", async () => {
    const elsewhere = path.join(root, "source");
    mkdirSync(elsewhere);
    const header = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 1));
    const otherHeader = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 9, OTHER_PASSPHRASE));
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await expect(unlock(`guess number ${attempt}`, { ageHeaderBase64: header })).resolves.toMatchObject({
        refusal: "wrong_passphrase",
      });
    }
    // Opens the header it came with, which proves nothing about this import's parts.
    await expect(unlock(OTHER_PASSPHRASE, { ageHeaderBase64: otherHeader })).resolves.toEqual({ ok: true });
    await expect(unlock(PASSPHRASE, { ageHeaderBase64: header })).resolves.toEqual({
      ok: false,
      refusal: "too_many_attempts",
    });
  });

  it("never replaces the passphrase the import holds with one that opens a caller's header", async () => {
    const elsewhere = path.join(root, "source");
    mkdirSync(elsewhere);
    const header = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 1));
    const otherHeader = await readAgeHeaderBase64(await writeEncryptedPart(elsewhere, 9, OTHER_PASSPHRASE));
    await expect(unlock(PASSPHRASE, { ageHeaderBase64: header })).resolves.toEqual({ ok: true });
    // Checked against the header the held passphrase opened, not the one sent.
    await expect(unlock(OTHER_PASSPHRASE, { ageHeaderBase64: otherHeader })).resolves.toEqual({
      ok: false,
      refusal: "wrong_passphrase",
    });
    // The same passphrase again is fine, and the import still opens its parts.
    await expect(unlock(PASSPHRASE)).resolves.toEqual({ ok: true });
    const part = await writeEncryptedPart(staging, 1);
    const zip = await openEncryptedStagedPart(part, importId);
    zip.close();
  });

  it("answers backup.import.unlock over the gateway with a code, never the passphrase", async () => {
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    try {
      await writeEncryptedPart(staging, 1);
      const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
      registerBackupGatewayMethods(
        { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
        { platformVersion: "test" },
      );
      const adminClient = { connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } } };
      const call = async (params: Record<string, unknown>, client: Record<string, unknown> = adminClient) => {
        const respond = vi.fn();
        await handlers.get("backup.import.unlock")!({ params, respond, client });
        return respond.mock.calls[0];
      };
      expect((await call({ importId, passphrase: PASSPHRASE }, { connect: { scopes: ["operator.admin"] } }))?.[0]).toBe(
        false,
      );
      expect(await call({ importId, passphrase: "wrong wrong wrong" })).toEqual([
        false,
        undefined,
        { code: "wrong_passphrase", message: "That passphrase does not open this backup." },
      ]);
      expect(await call({ importId, passphrase: PASSPHRASE })).toEqual([true, { unlocked: true }]);
      expect(isImportUnlocked(importId)).toBe(true);
      expect(await call({ importId: "unknown1", passphrase: PASSPHRASE })).toEqual([
        false,
        undefined,
        { code: "not_found", message: "import not found" },
      ]);
      expect(JSON.stringify(writeAudit.mock.calls)).not.toContain(PASSPHRASE);
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });

  it("audits each attempt without the passphrase", async () => {
    await writeEncryptedPart(staging, 1);
    await unlock("a wrong passphrase here");
    await unlock(PASSPHRASE);
    expect(writeAudit.mock.calls.map((call) => call[1])).toEqual(["import.unlock", "import.unlock"]);
    expect(writeAudit.mock.calls.map((call) => call[3])).toEqual([
      { outcome: "wrong_passphrase" },
      { outcome: "unlocked" },
    ]);
    const recorded = JSON.stringify(writeAudit.mock.calls);
    expect(recorded).not.toContain(PASSPHRASE);
    expect(recorded).not.toContain("a wrong passphrase here");
  });
});
