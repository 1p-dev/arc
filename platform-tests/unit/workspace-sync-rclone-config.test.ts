import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertRcloneConfigPermissions,
  bisyncListingSession,
  hardenRcloneConfigMode,
  importLegacyBisyncListings,
  importLegacyRcloneConfig,
  legacyCacheMarkerPath,
  legacyConfigMarkerPath,
  parseRcloneConfig,
  RCLONE_CONFIG_MODE,
  readRcloneConfigSection,
  removeRcloneConfigSection,
  renderRcloneConfig,
  resolveLegacyRcloneSources,
  upsertRcloneConfigSection,
} from "../../runtime/src/workspaces/rclone-config.js";

/**
 * The gateway's own rclone config file.
 *
 * Google Drive is configless, so the first cut of the child path worked on
 * Drive-only tenants and on nobody else: Dropbox, OneDrive, Box and the form
 * providers keep their tokens in a NAMED remote, and a named remote is a
 * section in an rclone config file that used to belong to the sidecar. This is
 * the file that replaces it, and it holds customers' OAuth refresh tokens, so
 * the tests that matter are about who can read it and about not importing the
 * old one twice.
 *
 * The fixtures deliberately contain token-shaped strings. Nothing here asserts
 * on a token's VALUE except to prove it survived a round trip, and no code path
 * under test is allowed to put one in a message.
 */

const onPosix = process.platform !== "win32";

let root: string;
let configPath: string;
let workdir: string;

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

/**
 * A token as rclone stores one: single-line JSON. The expiry is fixed rather
 * than relative, so the same call twice produces the same bytes -- these tests
 * compare tokens for equality across a write and a read.
 */
function tokenJson(access: string): string {
  return JSON.stringify({
    access_token: access, // secret-scan-ok: fixture
    refresh_token: `${access}-refresh`, // secret-scan-ok: fixture
    token_type: "Bearer",
    expiry: "2026-09-14T10:00:00.000Z",
  });
}

async function connect(name: string, token: string): Promise<void> {
  await upsertRcloneConfigSection({
    configPath,
    name,
    type: "dropbox",
    parameters: {
      client_id: "client-id",
      client_secret: "client-secret", // secret-scan-ok: fixture
      token,
      // A boolean arrives from the rc payload shape; the file wants text.
      config_is_local: false,
    },
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-rclone-config-"));
  configPath = path.join(root, "rclone", "rclone.conf");
  workdir = path.join(root, "rclone", ".cache", "rclone", "bisync");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe("the config format", () => {
  it("reads the sections rclone writes, and writes them back the same way", () => {
    const text = [
      "# a comment rclone leaves behind",
      "[dropbox-global-1234abcd]",
      "type = dropbox",
      `token = ${tokenJson("a")}`,
      "",
      "[box-global-5678ef01]",
      "type = box",
      "",
    ].join("\n");

    const sections = parseRcloneConfig(text);
    expect([...sections.keys()]).toEqual(["dropbox-global-1234abcd", "box-global-5678ef01"]);
    expect(sections.get("dropbox-global-1234abcd")?.type).toBe("dropbox");

    // A token is JSON with `=` inside it: the split is at the FIRST separator
    // only, or every remote comes back with a truncated token.
    expect(sections.get("dropbox-global-1234abcd")?.token).toBe(tokenJson("a"));
    expect(parseRcloneConfig(renderRcloneConfig(sections))).toEqual(sections);
  });

  it("skips what is not a section, rather than refusing a file rclone wrote", () => {
    const sections = parseRcloneConfig(
      ["; leading comment", "stray = value", "[]", "[good]", "type = box", "no-separator-line"].join("\n"),
    );
    expect([...sections.keys()]).toEqual(["good"]);
    expect(sections.get("good")).toEqual({ type: "box" });
  });

  it("refuses a value that would break out of its line, naming the key and not the value", async () => {
    await expect(
      upsertRcloneConfigSection({
        configPath,
        name: "dropbox-global-1234abcd",
        type: "dropbox",
        parameters: { token: "one\n[evil]\ntype = drive" },
      }),
    ).rejects.toThrow(/rclone_config_value_has_newline: token/);
    expect(fs.existsSync(configPath)).toBe(false);
  });
});

describe("the config writer", () => {
  it("creates a named remote's section, owner-only", async () => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));

    const section = await readRcloneConfigSection(configPath, "dropbox-global-1234abcd");
    expect(section?.type).toBe("dropbox");
    expect(section?.token).toBe(tokenJson("first"));
    expect(section?.client_id).toBe("client-id");
    // Booleans become text, because a config file has nothing else.
    expect(section?.config_is_local).toBe("false");
    if (onPosix) {
      expect(modeOf(configPath)).toBe(RCLONE_CONFIG_MODE);
    }
  });

  it("replaces a section on a refresh and leaves its neighbours alone", async () => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    await connect("box-global-5678ef01", tokenJson("box"));
    await connect("dropbox-global-1234abcd", tokenJson("refreshed"));

    expect((await readRcloneConfigSection(configPath, "dropbox-global-1234abcd"))?.token).toBe(tokenJson("refreshed"));
    expect((await readRcloneConfigSection(configPath, "box-global-5678ef01"))?.token).toBe(tokenJson("box"));
  });

  it("survives connects that land together", async () => {
    // Read-modify-write: an atomic rename does not save two writers from each
    // other, so the lock has to. Without it the second write drops the first.
    await Promise.all([
      connect("dropbox-global-1234abcd", tokenJson("one")),
      connect("box-global-5678ef01", tokenJson("two")),
      connect("onedrive-global-9012cdef", tokenJson("three")),
    ]);

    const sections = parseRcloneConfig(fs.readFileSync(configPath, "utf8"));
    expect([...sections.keys()].sort()).toEqual([
      "box-global-5678ef01",
      "dropbox-global-1234abcd",
      "onedrive-global-9012cdef",
    ]);
  });

  it("removes a section on disconnect, and says so only when there was one", async () => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    await connect("box-global-5678ef01", tokenJson("box"));

    await expect(removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" })).resolves.toBe(true);
    expect(await readRcloneConfigSection(configPath, "dropbox-global-1234abcd")).toBeUndefined();
    expect(await readRcloneConfigSection(configPath, "box-global-5678ef01")).toBeTruthy();
    // The token is gone from the bytes, not merely from the parse.
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("first");

    // A remote that was never there is not an error: `config/delete` treats it
    // the same way, and disconnect must not fail on a half-made connection.
    await expect(removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" })).resolves.toBe(false);
  });
});

describe("a config whose remotes cannot all be seen", () => {
  function writeConfig(content: string | Buffer): Buffer {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, content, { mode: 0o600 });
    return fs.readFileSync(configPath);
  }
  const add = () => connect("dropbox-global-1234abcd", tokenJson("new"));
  const remove = () => removeRcloneConfigSection({ configPath, name: "box-global-5678ef01" });

  it.each([
    [
      "is not UTF-8",
      Buffer.from("[box-global-5678ef01]\ntype = webdav\nuser = caf\u00e9\n", "latin1"),
      /not valid UTF-8.*convert it to UTF-8 first/s,
    ],
    [
      "is encrypted by rclone",
      "# Encrypted rclone configuration File\n\nRCLONE_ENCRYPT_V0:\nc2VjcmV0\n",
      /rclone_config_encrypted: .*rclone config encryption remove/s,
    ],
  ])("refuses to add or remove a drive when the file %s, and leaves it as it was", async (_label, content, reason) => {
    const before = writeConfig(content);

    await expect(add()).rejects.toThrow(reason);
    await expect(remove()).rejects.toThrow(reason);

    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
  });

  it.skipIf(!onPosix)("refuses when the file cannot be read, and says what to do", async () => {
    // A folder in the file's place fails the read for every user, root included.
    fs.mkdirSync(configPath, { recursive: true, mode: 0o700 });

    for (const change of [add, remove]) {
      await expect(change()).rejects.toThrow(/rclone_config_unreadable: .*could not be read \(EISDIR\).*retry/s);
    }
    expect(fs.readdirSync(path.dirname(configPath))).toEqual(["rclone.conf"]);
  });

  it.skipIf(!onPosix)("does not take a link to a file that is gone for a first use", async () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.symlinkSync(path.join(root, "not-mounted", "rclone.conf"), configPath);

    await expect(add()).rejects.toThrow(/rclone_config_unreadable/);
    expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
  });
});

describe("a change to one drive", () => {
  const box = "# kept by hand\r\n[box-global-5678ef01]\r\ntype = box\r\nodd line\r\nuser = caf\u00e9\r\n\r\n";
  const dropbox = "[dropbox-global-1234abcd]\ntype = dropbox\ntoken = old-secret\n\n"; // secret-scan-ok: fixture
  const sftp = "; the office server\n[sftp-global-9012cdef]\ntype = sftp\nhost = files.example.test";

  beforeEach(() => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, box + dropbox + sftp, { mode: 0o600 });
  });

  it("takes out only that drive's lines, and keeps every other byte", async () => {
    await removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(box + sftp);
  });

  it("replaces only that drive's lines, and adds a new one at the end", async () => {
    await connect("dropbox-global-1234abcd", "new-token");
    const replaced = fs.readFileSync(configPath, "utf8");
    expect(replaced.startsWith(`${box}[dropbox-global-1234abcd]\ntype = dropbox\n`)).toBe(true);
    expect(replaced.endsWith(`token = new-token\nconfig_is_local = false\n\n${sftp}`)).toBe(true); // secret-scan-ok: fixture
    expect(replaced).not.toContain("old-secret");

    await connect("s3-global-3456abcd", "s3-token");
    expect(fs.readFileSync(configPath, "utf8").startsWith(`${replaced}\n\n[s3-global-3456abcd]\n`)).toBe(true);
  });

  it.skipIf(!onPosix)("changes the file a link leads to, so no secret stays behind there", async () => {
    const realPath = path.join(root, "volume", "rclone.conf");
    fs.mkdirSync(path.dirname(realPath));
    fs.renameSync(configPath, realPath);
    fs.symlinkSync(realPath, configPath);

    await removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" });

    expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realPath, "utf8")).toBe(box + sftp);
    expect(fs.readdirSync(path.dirname(realPath))).toEqual(["rclone.conf"]);
  });

  it("takes out every section of a name that has two, so no secret stays behind", async () => {
    fs.appendFileSync(configPath, "\n\n[dropbox-global-1234abcd]\ntoken = second-secret\n"); // secret-scan-ok: fixture
    await removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(`${box}${sftp}\n\n`);
  });
});

describe.skipIf(!onPosix)("the permissions check", () => {
  it("passes a file nobody but the owner can read", async () => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    await expect(assertRcloneConfigPermissions(configPath)).resolves.toBeUndefined();
  });

  it("passes a file that is not there yet", async () => {
    await expect(assertRcloneConfigPermissions(configPath)).resolves.toBeUndefined();
  });

  it.each([
    ["group readable", 0o640],
    ["world readable", 0o604],
    ["group writable", 0o620],
  ])("refuses a %s file, naming the path and the mode it wants", async (_label, mode) => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    fs.chmodSync(configPath, mode);

    const error = await assertRcloneConfigPermissions(configPath).catch((thrown: Error) => thrown);
    expect(String(error)).toContain(configPath);
    expect(String(error)).toContain("0600");
    // The message reaches an operator. The token must not be in it.
    expect(String(error)).not.toContain("first");
  });

  it("refuses to write into a file that has been opened up", async () => {
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    fs.chmodSync(configPath, 0o644);

    await expect(connect("box-global-5678ef01", tokenJson("box"))).rejects.toThrow(/rclone_config_permissions/);
    await expect(removeRcloneConfigSection({ configPath, name: "dropbox-global-1234abcd" })).rejects.toThrow(
      /rclone_config_permissions/,
    );
  });

  it("puts the mode back after rclone has rewritten the file itself", async () => {
    // rclone saves a refreshed OAuth token into the config it was given. That
    // is the behaviour we want; the mode is ours to keep.
    await connect("dropbox-global-1234abcd", tokenJson("first"));
    fs.chmodSync(configPath, 0o644);

    await hardenRcloneConfigMode(configPath);

    expect(modeOf(configPath)).toBe(RCLONE_CONFIG_MODE);
    await expect(assertRcloneConfigPermissions(configPath)).resolves.toBeUndefined();
  });
});

describe("the one-time import of the sidecar's config", () => {
  let legacyPath: string;
  let markerPath: string;

  function writeLegacy(mode = 0o600): void {
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      [
        "[dropbox-job-a-1234abcd]",
        "type = dropbox",
        `token = ${tokenJson("legacy-dropbox")}`,
        "",
        "[onedrive-job-b-5678ef01]",
        "type = onedrive",
        `token = ${tokenJson("legacy-onedrive")}`,
        "drive_id = b!abc",
        "",
      ].join("\n"),
      { mode },
    );
    if (onPosix) {
      fs.chmodSync(legacyPath, mode);
    }
  }

  beforeEach(() => {
    legacyPath = path.join(root, "legacy", "rclone.conf");
    markerPath = legacyConfigMarkerPath(path.dirname(configPath));
  });

  it("imports the daemon's remotes once and records that it did", async () => {
    writeLegacy();

    const first = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });
    expect(first).toEqual({ status: "imported", remotes: 2 });

    expect((await readRcloneConfigSection(configPath, "dropbox-job-a-1234abcd"))?.token).toBe(
      tokenJson("legacy-dropbox"),
    );
    // Backend options ride across too, or a SharePoint library resolves to the
    // wrong drive.
    expect((await readRcloneConfigSection(configPath, "onedrive-job-b-5678ef01"))?.drive_id).toBe("b!abc");
    if (onPosix) {
      expect(modeOf(configPath)).toBe(RCLONE_CONFIG_MODE);
    }

    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    expect(marker.remotes).toBe(2);
    expect(marker.names).toEqual(["dropbox-job-a-1234abcd", "onedrive-job-b-5678ef01"]);
    // The marker is read by operators. Names, never tokens.
    expect(fs.readFileSync(markerPath, "utf8")).not.toContain("legacy-dropbox");
  });

  it("never imports twice, so a disconnected remote cannot come back", async () => {
    writeLegacy();
    await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });
    await removeRcloneConfigSection({ configPath, name: "dropbox-job-a-1234abcd" });

    const second = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    expect(second.status).toBe("already_imported");
    expect(await readRcloneConfigSection(configPath, "dropbox-job-a-1234abcd")).toBeUndefined();
  });

  it("leaves the legacy file exactly as it found it", async () => {
    writeLegacy();
    const before = fs.readFileSync(legacyPath, "utf8");

    await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    expect(fs.existsSync(legacyPath)).toBe(true);
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(before);
  });

  it("does nothing when no legacy path is given", async () => {
    const result = await importLegacyRcloneConfig({ configPath, legacyPath: undefined, markerPath });

    expect(result.status).toBe("no_legacy_path");
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("does nothing when the legacy path is not readable", async () => {
    const result = await importLegacyRcloneConfig({
      configPath,
      legacyPath: path.join(root, "nowhere", "rclone.conf"),
      markerPath,
    });

    expect(result.status).toBe("legacy_unreadable");
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("leaves a config we have already written alone", async () => {
    writeLegacy();
    await connect("box-global-5678ef01", tokenJson("ours"));

    const result = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    expect(result.status).toBe("own_config_not_empty");
    expect(await readRcloneConfigSection(configPath, "dropbox-job-a-1234abcd")).toBeUndefined();
    expect((await readRcloneConfigSection(configPath, "box-global-5678ef01"))?.token).toBe(tokenJson("ours"));
  });

  it("never writes over a config of ours that it cannot read, and leaves the import to be tried again", async () => {
    writeLegacy();
    const ours = Buffer.from("[webdav-global-1234abcd]\ntype = webdav\nuser = caf\u00e9\n", "latin1");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, ours, { mode: 0o600 });

    const result = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    // Reported, not thrown: the configless drives prepare through the import too.
    expect(result).toMatchObject({ status: "own_config_unreadable", remotes: 0 });
    expect(result.detail).toContain(configPath);
    expect(fs.readFileSync(configPath).equals(ours)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it.skipIf(!onPosix)("does not take an unreadable config of ours for an empty one", async () => {
    writeLegacy();
    fs.mkdirSync(configPath, { recursive: true, mode: 0o700 });

    await expect(importLegacyRcloneConfig({ configPath, legacyPath, markerPath })).resolves.toMatchObject({
      status: "own_config_unreadable",
    });
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("does not import a legacy file that is not UTF-8 with its bytes changed", async () => {
    writeLegacy();
    fs.appendFileSync(legacyPath, Buffer.from("user = caf\u00e9\n", "latin1"));

    const result = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    expect(result).toMatchObject({ status: "legacy_unreadable", detail: expect.stringContaining("not valid UTF-8") });
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it.skipIf(!onPosix)("refuses a legacy file anyone can read, and says what to fix", async () => {
    writeLegacy(0o644);

    const result = await importLegacyRcloneConfig({ configPath, legacyPath, markerPath });

    expect(result.status).toBe("refused_permissions");
    expect(result.detail).toContain(legacyPath);
    expect(result.detail).toContain("0600");
    expect(result.detail).not.toContain("legacy-dropbox");
    // Refused, not half-done: nothing written, and no marker to stop a retry
    // once an operator has fixed the mode.
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("reads both legacy paths from the environment the chart sets", () => {
    expect(
      resolveLegacyRcloneSources({
        RCLONE_LEGACY_CONFIG_PATH: " /legacy/rclone.conf ",
        RCLONE_LEGACY_CACHE_PATH: "/legacy/cache",
      }),
    ).toEqual({ configPath: "/legacy/rclone.conf", cachePath: "/legacy/cache" });
    expect(resolveLegacyRcloneSources({ RCLONE_LEGACY_CONFIG_PATH: "  " })).toEqual({
      configPath: undefined,
      cachePath: undefined,
    });
  });
});

describe("the one-time import of the sidecar's bisync listings", () => {
  let legacyCachePath: string;
  let markerPath: string;
  const pairA = "data_workspaces_ws-1_knowledge..dropbox-job-a_Knowledge";
  const pairB = "data_workspaces_ws-1_reports..dropbox-job-a_Reports";

  function writeLegacyListing(session: string, suffix: string, body: string, nested = true): void {
    const dir = nested ? path.join(legacyCachePath, "bisync") : legacyCachePath;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session}.${suffix}`), body);
  }

  beforeEach(() => {
    legacyCachePath = path.join(root, "legacy-cache");
    markerPath = legacyCacheMarkerPath(path.dirname(configPath));
  });

  it("names the pair a listing file belongs to, dots in the session and all", () => {
    expect(bisyncListingSession(`${pairA}.path1.lst`)).toBe(pairA);
    expect(bisyncListingSession(`${pairA}.path2.lst-old`)).toBe(pairA);
    expect(bisyncListingSession(`${pairA}.lck`)).toBeUndefined();
    expect(bisyncListingSession("README")).toBeUndefined();
  });

  it("brings a pair's prior listings across so its first child pass is not a re-baseline", async () => {
    writeLegacyListing(pairA, "path1.lst", "local side");
    writeLegacyListing(pairA, "path2.lst", "remote side");
    writeLegacyListing(pairA, "path1.lst-old", "older");
    // A lock left by a daemon that is gone is the stale lock the mount manager
    // recovers from; it must not be adopted.
    writeLegacyListing(pairA, "lck", "");

    const result = await importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath, markerPath });

    expect(result).toEqual({ status: "imported", pairs: 1, files: 3 });
    expect(fs.readFileSync(path.join(workdir, `${pairA}.path1.lst`), "utf8")).toBe("local side");
    expect(fs.existsSync(path.join(workdir, `${pairA}.path1.lst-old`))).toBe(true);
    expect(fs.existsSync(path.join(workdir, `${pairA}.lck`))).toBe(false);
  });

  it("takes the cache root or the bisync directory, whichever the chart mounted", async () => {
    writeLegacyListing(pairA, "path1.lst", "flat", false);

    await expect(
      importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath, markerPath }),
    ).resolves.toMatchObject({ status: "imported", pairs: 1 });
    expect(fs.readFileSync(path.join(workdir, `${pairA}.path1.lst`), "utf8")).toBe("flat");
  });

  it("never overwrites a pair the child has already synced", async () => {
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(workdir, `${pairA}.path1.lst`), "newer, ours");
    writeLegacyListing(pairA, "path1.lst", "older, the daemon's");
    writeLegacyListing(pairB, "path1.lst", "never synced here");

    const result = await importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath, markerPath });

    // An older listing over a newer one makes bisync propagate the difference
    // as a change: the local state wins, always.
    expect(fs.readFileSync(path.join(workdir, `${pairA}.path1.lst`), "utf8")).toBe("newer, ours");
    expect(fs.readFileSync(path.join(workdir, `${pairB}.path1.lst`), "utf8")).toBe("never synced here");
    expect(result.pairs).toBe(1);
  });

  it("runs once and then leaves the workdir to the child", async () => {
    writeLegacyListing(pairA, "path1.lst", "first");
    await importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath, markerPath });
    fs.rmSync(path.join(workdir, `${pairA}.path1.lst`));

    const second = await importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath, markerPath });

    expect(second.status).toBe("already_imported");
    expect(fs.existsSync(path.join(workdir, `${pairA}.path1.lst`))).toBe(false);
  });

  it("does nothing when the chart has mounted no cache", async () => {
    await expect(
      importLegacyBisyncListings({ bisyncWorkdir: workdir, legacyCachePath: undefined, markerPath }),
    ).resolves.toEqual({ status: "no_legacy_path", pairs: 0, files: 0 });
    expect(fs.existsSync(markerPath)).toBe(false);
  });
});
