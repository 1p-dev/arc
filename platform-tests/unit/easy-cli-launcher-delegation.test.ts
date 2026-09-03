import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Plan step 1.3: `openclaw.mjs` delegates to `easy.mjs`, proven by running it.
 *
 * The sibling naming test reads the two files and asserts the shim's shape.
 * That is not the same claim. What a container, a systemd unit and a deploy
 * script depend on is that `node <root>/openclaw.mjs <args>` still BOOTS the
 * CLI -- which needs the shim's relative import to resolve against `easy.mjs`'s
 * own URL rather than the shim's cwd, and needs argv to arrive untouched.
 * A file-shape assertion passes on a shim that cannot run.
 *
 * The launchers are copied into a temp root with a stand-in `dist/entry.js`, so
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
  const root = mkdtempSync(join(tmpdir(), "easy-launcher-"));
  for (const launcher of ["easy.mjs", "openclaw.mjs"]) {
    copyFileSync(join(runtimeDir, launcher), join(root, launcher));
  }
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
  // Guard the whole suite against the rename half-landing: without both files
  // the copy below throws inside beforeAll and every case reads as an infra
  // failure rather than as the missing launcher it is.
  for (const launcher of ["easy.mjs", "openclaw.mjs"]) {
    expect(existsSync(join(runtimeDir, launcher)), `runtime/${launcher} must exist`).toBe(true);
  }
});

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the CLI launchers boot", () => {
  it("loads the built entry through `easy.mjs`", () => {
    const root = makeRoot({ withDist: true });
    roots.push(root);
    const boot = bootFrom(root, "easy.mjs", ["gateway", "--bind", "lan"]);
    expect(boot.status, boot.stderr).toBe(0);
    const seen = JSON.parse(boot.stdout) as { marker: string; argv: string[] };
    expect(seen.marker).toBe("entry-ran");
    expect(seen.argv[1]).toBe(join(root, "easy.mjs"));
    expect(seen.argv.slice(2)).toEqual(["gateway", "--bind", "lan"]);
  });

  it("loads the same entry through the `openclaw.mjs` shim, with argv untouched", () => {
    const root = makeRoot({ withDist: true });
    roots.push(root);
    const boot = bootFrom(root, "openclaw.mjs", ["gateway", "--bind", "lan", "--port", "18789"]);
    expect(boot.status, boot.stderr).toBe(0);
    const seen = JSON.parse(boot.stdout) as { marker: string; argv: string[] };
    expect(seen.marker).toBe("entry-ran");
    // argv[1] stays the shim: that is what the entry-point guard in
    // `src/entry.ts` keys on, and why `openclaw.mjs` stays in its wrapper list.
    expect(seen.argv[1]).toBe(join(root, "openclaw.mjs"));
    expect(seen.argv.slice(2)).toEqual(["gateway", "--bind", "lan", "--port", "18789"]);
  });

  it("reports a missing build under the Easy name, through either launcher", () => {
    // The control: the cases above would pass against a launcher that silently
    // did nothing, because a silent launcher also exits 0 with empty output.
    // Here the entry is genuinely absent and both launchers must SAY so.
    const root = makeRoot({ withDist: false });
    roots.push(root);
    for (const launcher of ["easy.mjs", "openclaw.mjs"]) {
      const boot = bootFrom(root, launcher);
      expect(boot.status, `${launcher} must fail without a build`).not.toBe(0);
      expect(boot.stderr).toContain("easy: missing dist/entry");
    }
  });
});
