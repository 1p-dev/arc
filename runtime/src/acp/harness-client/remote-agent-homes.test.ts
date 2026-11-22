import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeRemoteHarnessAgentHomes } from "./remote-agent-homes.js";
import { REMOTE_HARNESSES_FOLDER } from "./remote-folder.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/**
 * An agent's own harness homes on a paired computer, deleted with the agent by a fixed script run there for real here
 * against a stand-in home: only the agent's folder in Arc's folder for each harness, a link in its place removed as a
 * link, a folder on the way that is a link refused, the agent's own work folder never touched, and nothing but the
 * script and checked names on its command line.
 */

let home = "";
let outside = "";

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-homes-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-homes-outside-")));
  fs.writeFileSync(path.join(outside, "precious.txt"), "keep me");
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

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

const geminiRoot = () => path.join(home, ...REMOTE_HARNESSES_FOLDER, "gemini", "arc-endpoint");

function seed(folder: string): string {
  const dir = path.join(geminiRoot(), folder);
  fs.mkdirSync(path.join(dir, ".gemini"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gemini", "GEMINI.md"), "- memory\n");
  return dir;
}

describe("an agent's own harness homes on a paired computer", () => {
  it("are deleted, and another agent's home and the agent's own work folder stay", async () => {
    const { transport, launches } = computer();
    seed("ada");
    const bob = seed("bob");
    const work = path.join(home, ".player-one", "agents", "ada");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "notes.md"), "the work");

    expect(await removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder: "ada" }] })).toEqual([
      "gemini",
    ]);
    expect(fs.existsSync(path.join(geminiRoot(), "ada"))).toBe(false);
    expect(fs.existsSync(path.join(bob, ".gemini", "GEMINI.md"))).toBe(true);
    expect(fs.readFileSync(path.join(work, "notes.md"), "utf8")).toBe("the work");
    // The command line holds the script and the checked names, nothing else.
    expect(launches[0]?.args.slice(2)).toEqual(["gemini", "ada"]);
    // Nothing there, or no folder of Arc's at all, is no error.
    expect(await removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder: "ada" }] })).toEqual(
      [],
    );
    expect(await removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "kimi", folder: "ada" }] })).toEqual([]);
  });

  it("removes a link in the home's place as a link, never what it points to", async () => {
    const { transport } = computer();
    fs.mkdirSync(geminiRoot(), { recursive: true });
    fs.symlinkSync(outside, path.join(geminiRoot(), "ada"));

    await removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder: "ada" }] });

    expect(fs.existsSync(path.join(geminiRoot(), "ada"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe("keep me");
  });

  it("refuses when a folder on the way is a link, and leaves what it points to", async () => {
    const { transport } = computer();
    fs.mkdirSync(path.join(outside, "arc-endpoint", "ada"), { recursive: true });
    fs.mkdirSync(path.join(home, ...REMOTE_HARNESSES_FOLDER), { recursive: true });
    fs.symlinkSync(outside, path.join(home, ...REMOTE_HARNESSES_FOLDER, "gemini"));

    await expect(
      removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder: "ada" }] }),
    ).rejects.toThrow(/could not be removed/u);
    expect(fs.existsSync(path.join(outside, "arc-endpoint", "ada"))).toBe(true);
    expect(fs.readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe("keep me");
  });

  // Another account's folder cannot be made without root, so the script sees one: a preload reports the path that
  // ends as given as owned by another uid, and every other path as it is.
  it.each([
    ["a folder on the way", "/arc-endpoint"],
    ["the home itself", "/arc-endpoint/ada"],
  ])("refuses when %s is another account's, and leaves the home", async (_what, foreign) => {
    const preload = path.join(outside, "foreign-owner.cjs");
    fs.writeFileSync(
      preload,
      [
        "const fs = require('node:fs');",
        "const lstat = fs.lstatSync;",
        "fs.lstatSync = (p, ...rest) => {",
        "  const st = lstat(p, ...rest);",
        "  if (!String(p).endsWith(process.env.FOREIGN_SUFFIX)) return st;",
        "  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1 });",
        "};",
      ].join("\n"),
    );
    const local = new LocalProcessTransport();
    const transport: AcpTransport = {
      open: async (launch) =>
        await local.open({
          ...launch,
          command: process.execPath,
          args: ["--require", preload, ...launch.args],
          env: { HOME: home, PATH: process.env.PATH ?? "", FOREIGN_SUFFIX: foreign },
        }),
    };
    const ada = seed("ada");

    await expect(
      removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder: "ada" }] }),
    ).rejects.toThrow(/could not be removed/u);
    expect(fs.readFileSync(path.join(ada, ".gemini", "GEMINI.md"), "utf8")).toBe("- memory\n");
  });

  it("sends no name that is not one folder, and starts nothing for it", async () => {
    const { transport, launches } = computer();
    for (const folder of ["../ada", "a/b", ".", "..", "", "a..b", "/etc"]) {
      await expect(
        removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "gemini", folder }] }),
        folder,
      ).rejects.toThrow(/not one folder/u);
    }
    await expect(
      removeRemoteHarnessAgentHomes({ transport, homes: [{ harness: "../gemini", folder: "ada" }] }),
    ).rejects.toThrow(/not one folder/u);
    expect(launches).toHaveLength(0);
  });
});
