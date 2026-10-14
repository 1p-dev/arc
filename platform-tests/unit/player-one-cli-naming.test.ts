import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The runtime CLI is `1p`, launched by `1p.mjs`. The package binds the name on
 * a host, and the image links it onto PATH as `/usr/local/bin/1p`. The
 * credential broker keeps its full name, `player-one-vault`, and has no short
 * alias.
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

describe("the runtime CLI ships from one launcher", () => {
  it("binds `1p` to `1p.mjs`", () => {
    expect(manifest().bin).toEqual({ "1p": PLAYER_ONE_LAUNCHER });
  });

  it("packages the launcher, an executable node script", () => {
    const launcherPath = resolve(repoRoot, "runtime", PLAYER_ONE_LAUNCHER);
    expect(existsSync(launcherPath), `${PLAYER_ONE_LAUNCHER} must exist`).toBe(true);
    expect(readFileSync(launcherPath, "utf8").startsWith("#!")).toBe(true);
    expect(manifest().files ?? [], `${PLAYER_ONE_LAUNCHER} must ship`).toContain(PLAYER_ONE_LAUNCHER);
  });

  it("points the `./cli-entry` export at the launcher that exists", () => {
    expect(manifest().exports?.["./cli-entry"]).toBe(`./${PLAYER_ONE_LAUNCHER}`);
  });
});

describe("the bare name `1p` on a tenant's PATH", () => {
  it("belongs to the runtime CLI in both images", () => {
    for (const dockerfile of ["Dockerfile", "runtime/Dockerfile"]) {
      expect(read(dockerfile), `${dockerfile} links 1p`).toMatch(/ln -sf? \/app\/1p\.mjs \/usr\/local\/bin\/1p\b/u);
    }
  });

  it("is not the credential broker's alias, in either place that installs the broker", () => {
    // The image and the bare-metal installer both install the broker; a census
    // that read only the Dockerfile would miss bare metal.
    expect(read("Dockerfile")).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/1p\b/u);
    expect(read("scripts/install-player-one-vault.sh")).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/1p\b/u);
  });

  it("still installs the broker under its own full name", () => {
    // Control for the case above: proving the alias is absent is worthless if
    // the binary is absent too.
    expect(read("Dockerfile")).toContain("/usr/local/bin/player-one-vault");
    expect(read("scripts/install-player-one-vault.sh")).toContain("/usr/local/bin/player-one-vault");
  });
});
