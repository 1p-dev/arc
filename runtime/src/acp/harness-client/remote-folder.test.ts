import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_HARNESSES_FOLDER, writeRemoteHarnessFolder } from "./remote-folder.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * Files of Arc's for a harness on a paired computer (`remote-folder.ts`), written by its fixed script, run here for
 * real against a stand-in home: owner-only folders of Arc's, files renamed into place, links refused or replaced and
 * never followed, and nothing but the script and two checked names on its command line.
 */

let home = "";

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-folder-home-")));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** The computer: this machine, with `home` as the account's home, recording each launch. */
function computer() {
  const launches: AcpLaunch[] = [];
  const local = new LocalProcessTransport();
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      return await local.open({
        ...launch,
        command: process.execPath,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
      });
    },
  };
  return { transport, launches };
}

const FOLDER = path.join(...REMOTE_HARNESSES_FOLDER);

describe("files of Arc's for a harness on a paired computer", () => {
  it("writes them into Arc's folder for the harness, owner-only, and answers its real path", async () => {
    const { transport, launches } = computer();
    const written = await writeRemoteHarnessFolder({
      transport,
      harness: "codex",
      folder: "arc-endpoint",
      files: { "models.json": '{"models":[]}\n', "config.toml": 'model_provider = "p1"\n' },
    });
    expect(written).toBe(path.join(home, FOLDER, "codex", "arc-endpoint"));
    for (const file of ["models.json", "config.toml"]) {
      expect(fs.statSync(path.join(written, file)).mode & 0o777).toBe(0o600);
    }
    for (const folder of [
      path.join(home, ".player-one"),
      path.join(home, FOLDER),
      path.join(home, FOLDER, "codex"),
      written,
    ]) {
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    }
    // The command line holds the fixed script and the two checked names; the files went on stdin.
    expect(launches[0]?.args.slice(2)).toEqual(["codex", "arc-endpoint"]);
    expect(JSON.stringify(launches[0]?.args)).not.toContain("model_provider");
    expect(launches[0]?.env).toEqual({});
  });

  it("writes a settings home by provider, and replaces a file there on the next start", async () => {
    const { transport } = computer();
    const first = await writeRemoteHarnessFolder({
      transport,
      harness: "kimi",
      folder: "arc-endpoint/openai",
      files: { "config.toml": "one" },
    });
    await writeRemoteHarnessFolder({
      transport,
      harness: "kimi",
      folder: "arc-endpoint/openai",
      files: { "config.toml": "two" },
    });
    expect(fs.readFileSync(path.join(first, "config.toml"), "utf8")).toBe("two");
    expect(fs.readdirSync(first)).toEqual(["config.toml"]);
  });

  it.each([
    ["a harness that is a path", { harness: "../kimi", folder: "arc-endpoint" }],
    ["a harness with a slash", { harness: "kimi/x", folder: "arc-endpoint" }],
    ["a folder that climbs", { harness: "kimi", folder: "arc-endpoint/../../.ssh" }],
    ["an absolute folder", { harness: "kimi", folder: "/etc" }],
    ["a hidden folder", { harness: "kimi", folder: ".config" }],
    ["a folder with a backslash", { harness: "kimi", folder: "arc\\endpoint" }],
    ["a folder too deep", { harness: "kimi", folder: "a/b/c/d" }],
  ])("refuses %s before anything starts there", async (_label, names) => {
    const { transport, launches } = computer();
    await expect(writeRemoteHarnessFolder({ transport, ...names, files: { a: "b" } })).rejects.toThrow();
    expect(launches).toHaveLength(0);
  });

  it.each([
    ["a file named by a path", { "../x": "y" }],
    ["a hidden file", { ".bashrc": "y" }],
    ["too many files", Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, "y"]))],
  ])("refuses %s before anything starts there", async (_label, files) => {
    const { transport, launches } = computer();
    await expect(
      writeRemoteHarnessFolder({ transport, harness: "kimi", folder: "arc-endpoint", files }),
    ).rejects.toThrow();
    expect(launches).toHaveLength(0);
  });

  it("refuses when a folder on the way is a link, and writes nothing where it points", async () => {
    const decoy = fs.mkdtempSync(path.join(os.tmpdir(), "remote-folder-decoy-"));
    try {
      fs.mkdirSync(path.join(home, FOLDER), { recursive: true, mode: 0o700 });
      fs.symlinkSync(decoy, path.join(home, FOLDER, "kimi"));
      const { transport } = computer();
      await expect(
        writeRemoteHarnessFolder({ transport, harness: "kimi", folder: "arc-endpoint", files: { "config.toml": "x" } }),
      ).rejects.toThrow("could not be written");
      expect(fs.readdirSync(decoy)).toEqual([]);
    } finally {
      fs.rmSync(decoy, { recursive: true, force: true });
    }
  });

  it("replaces a link left at a file's place, and never writes through it", async () => {
    const decoy = path.join(home, "decoy.txt");
    fs.writeFileSync(decoy, "keep");
    const target = path.join(home, FOLDER, "codex", "arc-endpoint");
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    fs.symlinkSync(decoy, path.join(target, "config.toml"));
    const { transport } = computer();
    await writeRemoteHarnessFolder({
      transport,
      harness: "codex",
      folder: "arc-endpoint",
      files: { "config.toml": "new" },
    });
    expect(fs.readFileSync(decoy, "utf8")).toBe("keep");
    expect(fs.lstatSync(path.join(target, "config.toml")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(target, "config.toml"), "utf8")).toBe("new");
  });

  it("refuses an answer that is not the folder it was asked to write", async () => {
    const transport: AcpTransport = {
      open: async () => ({
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("/home/sam/.ssh"));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(0),
      }),
    };
    await expect(
      writeRemoteHarnessFolder({ transport, harness: "kimi", folder: "arc-endpoint", files: { a: "b" } }),
    ).rejects.toThrow("could not be written");
  });
});
