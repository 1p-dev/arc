import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDockerSetupShim, dockerSetupTsxBin } from "../helpers/docker-setup-shim.js";

/**
 * easy-instance-conversion: the container pre-flight's one call into the
 * one-time Easy instance conversion (runtime/src/conversions/README.md),
 * driven through the real `ops/deploy/docker-setup.mjs`.
 *
 * The script reaches the conversion by the package export
 * `player-one/conversions/easy-instance`, the way the image does. These pin
 * the call site's contract: it runs before the rest of the pre-flight, a
 * dry run stops the boot with the tree untouched, an image without the export
 * boots as if the conversion never existed, and an export whose file is
 * missing (a broken build) fails the boot instead of skipping silently.
 *
 * Removed with the conversion (step 5 of the README's removal list).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let root: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

type Roots = { home: string; configHome: string; stateDir: string };

/** An Easy-shaped tree: the restored export after infra renamed `openclaw-home/` to `home/`. */
function easyTree(): Roots {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-conversion-boot-"));
  const home = path.join(root, "node");
  const configHome = path.join(home, ".1p");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(configHome, "workspaces", "main", ".openclaw"), { recursive: true });
  fs.writeFileSync(path.join(configHome, "workspaces", "main", ".openclaw", "workspace-state.json"), "{}\n");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "openclaw.json"),
    `${JSON.stringify({ gateway: { mode: "local" } }, null, 2)}\n`,
  );
  // The pre-flight's own one-time steps already ran on the old instance.
  for (const marker of [
    ".setup-done",
    ".state-merge-v2.done",
    ".historical-path-recovery-v2.done",
    ".orchestration-db-migrate-v2.done",
  ]) {
    fs.writeFileSync(path.join(stateDir, marker), "done\n");
  }
  return { home, configHome, stateDir };
}

/** The shim the other pre-flight tests use, plus the conversion export pointing at `target`. */
function shimWithConversion(target: "source" | "missing" | "absent"): string {
  const scriptDir = createDockerSetupShim(String(root));
  if (target === "absent") return scriptDir;
  const pkgDir = path.join(scriptDir, "node_modules", "player-one");
  const pkgFile = path.join(pkgDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  pkg.exports["./conversions/easy-instance"] = "./conversions/easy-instance.mjs";
  fs.writeFileSync(pkgFile, JSON.stringify(pkg), "utf8");
  if (target === "source") {
    const source = path.join(repoRoot, "runtime", "src", "conversions", "easy-instance", "index.ts");
    fs.mkdirSync(path.join(pkgDir, "conversions"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "conversions", "easy-instance.mjs"),
      `export * from ${JSON.stringify(String(new URL(`file://${source}`)))};\n`,
      "utf8",
    );
  }
  return scriptDir;
}

function preflight(scriptDir: string, roots: Roots, extraEnv: Record<string, string> = {}) {
  return spawnSync(dockerSetupTsxBin(), [path.join(scriptDir, "docker-setup.mjs")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: roots.home,
      PLAYER_ONE_HOME: "",
      PLAYER_ONE_CONFIG_PATH: "",
      PLAYER_ONE_STATE_DIR: roots.stateDir,
      PLAYER_ONE_BUNDLED_PLUGIN_ROOT: path.join(String(root), "bundled"),
      PLAYER_ONE_EASY_CONVERSION_DRY_RUN: "",
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

describe("easy-instance-conversion: the pre-flight's call", () => {
  it("converts before the rest of the pre-flight, and re-links the old home on the next boot", () => {
    const roots = easyTree();
    const configText = fs.readFileSync(path.join(roots.stateDir, "openclaw.json"), "utf8");
    const scriptDir = shimWithConversion("source");

    const first = preflight(scriptDir, roots);
    expect(first.status, `stdout=${first.stdout}\nstderr=${first.stderr}`).toBe(0);
    expect(first.stdout).toContain("[easy-conversion] old Easy instance found");
    expect(first.stdout).toContain("Pre-flight setup (fast path).");
    expect(first.stdout.indexOf("[easy-conversion]")).toBeLessThan(first.stdout.indexOf("Pre-flight setup"));
    expect(fs.readFileSync(path.join(roots.stateDir, "1p.json"), "utf8")).toBe(configText);
    expect(fs.existsSync(path.join(roots.stateDir, "openclaw.json"))).toBe(false);
    expect(fs.readlinkSync(path.join(roots.home, ".openclaw"))).toBe(".1p");
    expect(fs.lstatSync(path.join(roots.configHome, "workspaces", "main", ".1p")).isDirectory()).toBe(true);
    const marker = JSON.parse(fs.readFileSync(path.join(roots.stateDir, ".converted-from-easy.json"), "utf8"));
    expect(marker.status).toBe("complete");

    // A restart wipes the container overlay, and with it the link.
    fs.rmSync(path.join(roots.home, ".openclaw"));
    const second = preflight(scriptDir, roots);
    expect(second.status, `stdout=${second.stdout}\nstderr=${second.stderr}`).toBe(0);
    expect(fs.readlinkSync(path.join(roots.home, ".openclaw"))).toBe(".1p");
    expect(fs.readFileSync(path.join(roots.stateDir, "1p.json"), "utf8")).toBe(configText);
  });

  it("stops the boot after a dry run, with the restored tree untouched", () => {
    const roots = easyTree();
    const scriptDir = shimWithConversion("source");
    const result = preflight(scriptDir, roots, { PLAYER_ONE_EASY_CONVERSION_DRY_RUN: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("config: would rename openclaw.json to 1p.json");
    expect(result.stderr).toContain("dry run finished and nothing was changed");
    expect(result.stdout).not.toContain("Pre-flight setup");
    expect(fs.existsSync(path.join(roots.stateDir, "openclaw.json"))).toBe(true);
    expect(fs.existsSync(path.join(roots.stateDir, "1p.json"))).toBe(false);
    expect(fs.existsSync(path.join(roots.stateDir, ".converted-from-easy.json"))).toBe(false);
    expect(fs.existsSync(path.join(roots.home, ".openclaw"))).toBe(false);
  });

  it("boots as before on an image without the conversion", () => {
    const roots = easyTree();
    const result = preflight(shimWithConversion("absent"), roots);
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain("[easy-conversion]");
    expect(fs.existsSync(path.join(roots.stateDir, "openclaw.json"))).toBe(true);
  });

  it("fails the boot when the export names a file the build did not produce", () => {
    const roots = easyTree();
    const result = preflight(shimWithConversion("missing"), roots);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/u);
    expect(fs.existsSync(path.join(roots.stateDir, "openclaw.json"))).toBe(true);
  });
});
