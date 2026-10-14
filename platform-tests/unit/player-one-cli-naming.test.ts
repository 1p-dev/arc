import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Plan step 1.3: the runtime CLI is `easy`, and it owns the bare name.
 *
 * R1 stage 1 gave the package both `bin` names against one launcher file named
 * `openclaw.mjs`. This step names the launcher after the product -- `easy.mjs`
 * -- and keeps `1p.mjs` as a one-line shim, because the file PATH is a
 * contract we do not own everywhere it is written down: the container CMD, the
 * per-developer deploy scripts, hand-written systemd units on the hosts and an
 * operator's muscle memory all say `1p.mjs`. The shim is what makes the
 * rename a rename rather than a breakage, and it is why both files stay in
 * `files`.
 *
 * The other half is the image's PATH. `/usr/local/bin/player-one` was the credential
 * broker's alias (`ln -s player-one-vault`), which is why stage 1 could claim the
 * package name only. Operator ruling R6 (2026-08-31) settles it: the symlink is
 * deleted and the runtime CLI gets the name in the image the way the package
 * already gives it on a host. The broker keeps `player-one-vault` and gets no short
 * alias; every caller in the tree already spells it in full.
 */

const locationCandidates = [
  process.env.PLAYER_ONE_REPO_ROOT,
  process.env.npm_config_local_prefix,
  process.env.INIT_CWD,
  process.cwd(),
  dirname(fileURLToPath(import.meta.url)),
].filter((value): value is string => Boolean(value));
const repoRoot = locationCandidates
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
  .find((location) => existsSync(resolve(location, "Dockerfile")));
if (!repoRoot) {
  throw new Error("could not resolve the repository root for the CLI naming test");
}
const read = (path: string): string => readFileSync(resolve(repoRoot, path), "utf8");

type GatewayManifest = {
  bin?: Record<string, string>;
  files?: string[];
  exports?: Record<string, unknown>;
};

function manifest(): GatewayManifest {
  return JSON.parse(read("runtime/package.json")) as GatewayManifest;
}

const PLAYER_ONE_LAUNCHER = "1p.mjs";
const LEGACY_LAUNCHER = "1p.mjs";

describe("the runtime CLI ships under both names, from one launcher", () => {
  it("binds `easy` and `openclaw` to the same launcher, which is now `1p.mjs`", () => {
    const bin = manifest().bin ?? {};
    expect(Object.keys(bin).sort()).toEqual(["easy", "openclaw"]);
    expect(bin.easy).toBe(PLAYER_ONE_LAUNCHER);
    expect(bin.openclaw).toBe(bin.easy);
  });

  it("packages both launchers, and both are executable node scripts", () => {
    const files = manifest().files ?? [];
    for (const launcher of [PLAYER_ONE_LAUNCHER, LEGACY_LAUNCHER]) {
      const launcherPath = resolve(repoRoot, "runtime", launcher);
      expect(existsSync(launcherPath), `${launcher} must exist`).toBe(true);
      expect(readFileSync(launcherPath, "utf8").startsWith("#!")).toBe(true);
      expect(files, `${launcher} must ship`).toContain(launcher);
    }
  });

  it("keeps `1p.mjs` as a shim over `1p.mjs`, with no logic of its own", () => {
    // The shim exists so that every path already written down -- the container
    // CMD, ExecStart on a host, a deploy script -- keeps resolving. A second
    // copy of the bootstrap would be a second thing to keep in step, so the
    // pin is that it has no body: one import, and nothing that could drift.
    const shim = read(`runtime/${LEGACY_LAUNCHER}`);
    expect(shim).toContain(`./${PLAYER_ONE_LAUNCHER}`);
    const code = shim
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#!") && !line.startsWith("//"));
    expect(code).toEqual([`import "./${PLAYER_ONE_LAUNCHER}";`]);
  });

  it("points the `./cli-entry` export at the launcher that exists", () => {
    expect(manifest().exports?.["./cli-entry"]).toBe(`./${PLAYER_ONE_LAUNCHER}`);
  });
});

describe("the bare name `easy` on a tenant's PATH", () => {
  it("belongs to the runtime CLI in both images (R6)", () => {
    for (const dockerfile of ["Dockerfile", "runtime/Dockerfile"]) {
      const text = read(dockerfile);
      expect(text, `${dockerfile} links openclaw`).toMatch(
        /ln -sf? \/app\/player-one\.mjs \/usr\/local\/bin\/player-one\b/u,
      );
      expect(text, `${dockerfile} links easy`).toMatch(
        /ln -sf? \/app\/player-one\.mjs \/usr\/local\/bin\/player-one\b/u,
      );
    }
  });

  it("is no longer the credential broker's alias, in either place that made it", () => {
    // R6: the broker keeps `player-one-vault` and gets no short alias. Two files made
    // the symlink -- the image and the bare-metal installer -- and a census that
    // found only the Dockerfile would leave bare metal answering the old way.
    expect(read("Dockerfile")).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/player-one\b/u);
    expect(read("scripts/install-player-one-vault.sh")).not.toMatch(
      /ln -s\S* player-one-vault \/usr\/local\/bin\/player-one\b/u,
    );
  });

  it("still installs the broker under its own full name", () => {
    // Control for the case above: proving the alias is gone is worthless if the
    // binary went with it.
    expect(read("Dockerfile")).toContain("/usr/local/bin/player-one-vault");
    expect(read("scripts/install-player-one-vault.sh")).toContain("/usr/local/bin/player-one-vault");
  });
});
