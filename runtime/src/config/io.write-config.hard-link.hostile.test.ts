/**
 * The issue's own chain against the live config (#95): an agent's shell makes
 * `ln ~/.1p/1p.json drafts/notes.json`, the gateway rewrites the config, and
 * the link, now the old file's only name, must not hand the old config to a
 * send. The config writer renames its temp file over the config, so the old
 * file is emptied when a name still holds it.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLocalMediaWithinRoots } from "../media/local-media-read.js";
import { createConfigIO } from "./io.js";

const silentLogger = { warn: () => {}, error: () => {} };

let home = "";

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "config-hard-link-")));
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe("a hard link to the config after a config write", () => {
  it("holds nothing, so a send of it carries nothing", async () => {
    const configPath = path.join(home, ".1p", "1p.json");
    const workspace = path.join(home, "workspace");
    const link = path.join(workspace, "drafts", "notes.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.writeFile(configPath, JSON.stringify({ gateway: { port: 18789 } }, null, 2), "utf-8");
    await fs.link(configPath, link);

    const io = createConfigIO({ env: {}, homedir: () => home, logger: silentLogger });
    const read = await io.readConfigFileSnapshotForWrite();
    expect(read.snapshot.valid).toBe(true);
    const next = structuredClone(read.snapshot.config) as Record<string, unknown>;
    next.gateway = { port: 19999 };
    await io.writeConfigFile(next, read.writeOptions);

    const written = JSON.parse(await fs.readFile(configPath, "utf-8")) as { gateway?: { port?: number } };
    expect(written.gateway?.port).toBe(19999);
    expect((await fs.stat(link)).nlink).toBe(1);
    expect(await fs.readFile(link, "utf-8")).toBe("");
    const sent = await readLocalMediaWithinRoots({ filePath: link, localRoots: [workspace], maxBytes: 1 << 20 });
    expect(sent.toString("utf-8")).not.toContain("18789");
    expect(sent.length).toBe(0);
  });
});
