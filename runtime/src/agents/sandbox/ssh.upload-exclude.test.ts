/**
 * The jail upload leaves the agent-write-only files out: the tar the gateway
 * streams into the jail is built by the real `tar` with the arguments the
 * upload uses, and listed back.
 *
 * Hostile spellings included: the name in any letter case, at any depth, and
 * neighbours that only resemble it, which must still travel, so the pattern is
 * shown to be exactly as wide as the name and no wider.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_WRITE_ONLY_WORKSPACE_FILES } from "../../canon/agent-write-only-workspace-files.js";
import { buildUploadTarArgs, caseInsensitiveTarExclude } from "./ssh.js";

const hasTar = spawnSync("tar", ["--version"]).status === 0;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ssh-upload-exclude-"));
  mkdirSync(path.join(dir, "KNOWLEDGE", "deep"), { recursive: true });
  for (const name of [
    "ROLE.md",
    "SUGGESTIONS.md",
    "KNOWLEDGE/suggestions.md",
    "KNOWLEDGE/deep/Suggestions.MD",
    // Neighbours: these are not the notebook and must still reach the jail.
    "KNOWLEDGE/SUGGESTIONS.md.txt",
    "KNOWLEDGE/MY-SUGGESTIONS.md",
    "KNOWLEDGE/SUGGESTIONSxmd",
  ]) {
    writeFileSync(path.join(dir, name), name);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function members(args: string[]): string[] {
  const packed = spawnSync("tar", args, { maxBuffer: 16 * 1024 * 1024 });
  expect(packed.status, packed.stderr.toString()).toBe(0);
  const listed = spawnSync("tar", ["-tf", "-"], { input: packed.stdout });
  expect(listed.status, listed.stderr.toString()).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .filter((line) => line && !line.endsWith("/"))
    .map((line) => line.replace(/^\.\//, ""))
    .toSorted();
}

describe("the jail upload", () => {
  it("escapes everything in the pattern that is not a letter", () => {
    expect(caseInsensitiveTarExclude("a.b")).toBe("--exclude=[aA]\\.[bB]");
  });

  it.skipIf(!hasTar)("leaves the agent-write-only files out, in any case and at any depth, and nothing else", () => {
    const sent = members(buildUploadTarArgs(dir, AGENT_WRITE_ONLY_WORKSPACE_FILES));
    expect(sent).toEqual(
      ["KNOWLEDGE/MY-SUGGESTIONS.md", "KNOWLEDGE/SUGGESTIONS.md.txt", "KNOWLEDGE/SUGGESTIONSxmd", "ROLE.md"].toSorted(),
    );
    // THE CONTROL: without the exclusion every file travels.
    expect(members(buildUploadTarArgs(dir))).toHaveLength(7);
  });
});
