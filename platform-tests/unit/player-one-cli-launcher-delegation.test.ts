import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * `1p.mjs` boots the CLI, proven by running it.
 *
 * The sibling naming test reads the manifest and asserts the binding. That is
 * not the same claim. What a container, a systemd unit and a deploy script
 * depend on is that `node <root>/1p.mjs <args>` BOOTS the CLI, with argv
 * arriving untouched. A file-shape assertion passes on a launcher that cannot
 * run.
 *
 * The launcher is copied into a temp root with a stand-in `dist/entry.js`, so
 * the pin needs no build and cannot be answered by a stale `dist/` in the
 * worktree.
 */

const runtimeDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../runtime");

type Boot = { status: number | null; stdout: string; stderr: string };

function bootFrom(root: string, launcher: string, args: string[] = []): Boot {
  const result = spawnSync(process.execPath, [join(root, launcher), ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function makeRoot(options: { withDist: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), "player-one-launcher-"));
  copyFileSync(join(runtimeDir, "1p.mjs"), join(root, "1p.mjs"));
  if (options.withDist) {
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(
      join(root, "dist", "entry.js"),
      "process.stdout.write(JSON.stringify({ marker: 'entry-ran', argv: process.argv }));\n",
      "utf8",
    );
  }
  return root;
}

const roots: string[] = [];

beforeAll(() => {
  // Without the launcher the copy below throws inside each case, which reads as
  // an infra failure rather than as the missing launcher it is.
  expect(existsSync(join(runtimeDir, "1p.mjs")), "runtime/1p.mjs must exist").toBe(true);
});

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the CLI launcher boots", () => {
  it("loads the built entry through `1p.mjs`", () => {
    const root = makeRoot({ withDist: true });
    roots.push(root);
    const boot = bootFrom(root, "1p.mjs", ["gateway", "--bind", "lan"]);
    expect(boot.status, boot.stderr).toBe(0);
    const seen = JSON.parse(boot.stdout) as { marker: string; argv: string[] };
    expect(seen.marker).toBe("entry-ran");
    expect(seen.argv[1]).toBe(join(root, "1p.mjs"));
    expect(seen.argv.slice(2)).toEqual(["gateway", "--bind", "lan"]);
  });

  it("reports a missing build under the CLI's name", () => {
    // The control: the case above would pass against a launcher that silently
    // did nothing, because a silent launcher also exits 0 with empty output.
    // Here the entry is genuinely absent and the launcher must SAY so.
    const root = makeRoot({ withDist: false });
    roots.push(root);
    const boot = bootFrom(root, "1p.mjs");
    expect(boot.status, "1p.mjs must fail without a build").not.toBe(0);
    expect(boot.stderr).toContain("1p: missing dist/entry");
  });
});
