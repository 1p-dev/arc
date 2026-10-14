import { describe, expect, it } from "vitest";
import {
  censusKey,
  decodeMoveCode,
  encodeMoveCode,
  formatPartFileName,
  formatPreparedSetManifestFileName,
  instanceArchivePath,
  isSafeRelativePath,
  isValidMoveOrigin,
  MOVE_CODE_PREFIX,
  MOVE_CODE_PREFIXES,
  moveSourceSidePeerId,
  moveTargetSidePeerId,
  moveTransferPurpose,
  parseMoveTransferPurpose,
  parsePartFileName,
  restoreStagingDir,
  rowDumpArchivePath,
} from "./full-contracts.js";

const SECRET = Buffer.alloc(32, 7).toString("base64url"); // secret-scan-ok: a fixed test key, not a credential
const FIELDS = { origin: "https://old.example.test", sourcePeerId: "peer-abc", exportId: "exp123", secret: SECRET };

describe("move code", () => {
  it("round-trips its fields and never carries anything else", () => {
    const code = encodeMoveCode(FIELDS);
    expect(code.startsWith(MOVE_CODE_PREFIX)).toBe(true);
    expect(decodeMoveCode(`  ${code}\n`)).toEqual({ ok: true, fields: FIELDS });
    const json = JSON.parse(Buffer.from(code.slice(MOVE_CODE_PREFIX.length), "base64url").toString("utf8"));
    expect(Object.keys(json).toSorted()).toEqual(["e", "k", "p", "u"]);
  });

  it("refuses what is not a valid code", () => {
    expect(decodeMoveCode("hello")).toEqual({ ok: false, error: "not_a_move_code" });
    expect(decodeMoveCode(`${MOVE_CODE_PREFIX}!!`)).toEqual({ ok: false, error: "malformed" });
    expect(decodeMoveCode(`${MOVE_CODE_PREFIX}${"a".repeat(3000)}`)).toEqual({ ok: false, error: "too_long" });
    const insecure = `${MOVE_CODE_PREFIX}${Buffer.from(JSON.stringify({ u: "http://old.example.test", p: "p", e: "e1", k: SECRET })).toString("base64url")}`;
    expect(decodeMoveCode(insecure)).toEqual({ ok: false, error: "insecure_origin" });
    expect(() => encodeMoveCode({ ...FIELDS, secret: "short" })).toThrow("bad_secret");
    expect(() => encodeMoveCode({ ...FIELDS, exportId: "../x" })).toThrow("bad_export_id");
  });

  it("reads a code an instance from before the rename minted, and mints only ours (ruling 45)", () => {
    // Literal on purpose: the prefix an old build's Backups page shows.
    expect(MOVE_CODE_PREFIXES).toEqual([MOVE_CODE_PREFIX, "easy-move-1."]);
    const ours = encodeMoveCode(FIELDS);
    const old = `easy-move-1.${ours.slice(MOVE_CODE_PREFIX.length)}`;
    expect(decodeMoveCode(` ${old} `)).toEqual({ ok: true, fields: FIELDS });
    expect(decodeMoveCode("easy-move-1.!!")).toEqual({ ok: false, error: "malformed" });
    expect(decodeMoveCode(`easy-move-1.${"a".repeat(3000)}`)).toEqual({ ok: false, error: "too_long" });
    // A near miss is still not a code.
    expect(decodeMoveCode(`easy-move-2.${ours.slice(MOVE_CODE_PREFIX.length)}`)).toEqual({
      ok: false,
      error: "not_a_move_code",
    });
    expect(decodeMoveCode(`openclaw-move-1.${ours.slice(MOVE_CODE_PREFIX.length)}`)).toEqual({
      ok: false,
      error: "not_a_move_code",
    });
  });

  it("accepts HTTPS origins only, or loopback HTTP when asked", () => {
    expect(isValidMoveOrigin("https://old.example.test")).toBe(true);
    expect(isValidMoveOrigin("https://old.example.test/path")).toBe(false);
    expect(isValidMoveOrigin("https://user:pw@old.example.test")).toBe(false); // pii-ok: a URL with credentials the validator must refuse
    expect(isValidMoveOrigin("http://127.0.0.1:4000")).toBe(false);
    expect(isValidMoveOrigin("http://127.0.0.1:4000", true)).toBe(true);
    expect(isValidMoveOrigin("http://localhost:4000", true)).toBe(false);
  });

  it("names peers so neither side can collide with an A2A peer id", () => {
    expect(moveSourceSidePeerId(SECRET)).toMatch(/^code:[0-9a-f]{32}$/);
    expect(moveSourceSidePeerId(SECRET)).toBe(moveSourceSidePeerId(SECRET));
    expect(moveTargetSidePeerId("peer-abc")).toBe("move:peer-abc");
  });

  it("round-trips transfer purposes and rejects foreign ones", () => {
    const part = moveTransferPurpose({ exportId: "exp123", part: 4 });
    expect(part).toEqual({ kind: "backup-move", ref: "exp123:4" });
    expect(parseMoveTransferPurpose(part)).toEqual({ exportId: "exp123", part: 4 });
    expect(parseMoveTransferPurpose(moveTransferPurpose({ exportId: "exp123", part: "manifest" }))).toEqual({
      exportId: "exp123",
      part: "manifest",
    });
    expect(parseMoveTransferPurpose({ kind: "conversation", ref: "exp123:4" })).toBeNull();
    expect(parseMoveTransferPurpose({ kind: "backup-move", ref: "exp123:0" })).toBeNull();
  });
});

describe("part and archive names", () => {
  it("formats and reads part names, tolerating browser renames", () => {
    expect(formatPartFileName("exp123", 2, false)).toBe("export-exp123-part-002.zip");
    expect(formatPartFileName("exp123", 2, true)).toBe("export-exp123-part-002.zip.age");
    expect(parsePartFileName("export-exp123-part-002 (1).zip.age")).toEqual({
      exportId: "exp123",
      partNumber: 2,
      encrypted: true,
    });
    expect(parsePartFileName("export-exp123-part-002-1.zip")).toEqual({
      exportId: "exp123",
      partNumber: 2,
      encrypted: false,
    });
    // Chrome and Edge number a re-download before the last extension, Firefox without the space.
    for (const name of ["export-exp123-part-002.zip (1).age", "export-exp123-part-002.zip(1).age"]) {
      expect(parsePartFileName(name)).toEqual({ exportId: "exp123", partNumber: 2, encrypted: true });
    }
    expect(parsePartFileName("export-exp123-part-002.zip (1)")).toBeNull();
    expect(parsePartFileName("holiday.zip")).toBeNull();
    expect(parsePartFileName("export-exp123-part-000.zip")).toBeNull();
    expect(formatPreparedSetManifestFileName("exp123", true)).toBe("export-exp123.master-manifest.json.age");
  });

  it("keeps instance archive paths inside their root", () => {
    expect(instanceArchivePath("files", "state", "branding/logo.png", false)).toBe(
      "instance/files/state/branding/logo.png",
    );
    expect(instanceArchivePath("databases", "state", "usage.db", true)).toBe(
      "instance/secrets/databases/state/usage.db",
    );
    expect(rowDumpArchivePath("1p.db", "ui_preferences", false)).toBe("instance/rows/1p.db/ui_preferences.jsonl");
    for (const bad of ["", "/etc/passwd", "a/../b", "a//b", "a\\b", "./a"]) {
      expect(isSafeRelativePath(bad)).toBe(false);
      expect(() => instanceArchivePath("files", "home", bad, false)).toThrow("unsafe_instance_path");
    }
    expect(() => rowDumpArchivePath("1p.db", "x; drop", false)).toThrow("unsafe_table_name");
    expect(() => restoreStagingDir("../x")).toThrow("invalid_import_id");
    expect(restoreStagingDir("imp1")).toBe(".restore/imp1");
  });

  it("gives every census store a distinct key", () => {
    expect(censusKey({ kind: "path", root: "state", path: "usage.db" })).toBe("path:state:usage.db");
    expect(censusKey({ kind: "table", database: "1p.db", table: "api_keys" })).toBe("table:1p.db:api_keys");
    expect(censusKey({ kind: "configKey", key: "models" })).toBe("config:models");
  });
});
