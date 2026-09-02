import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * R1 stage 1 step 1: the gateway CLI answers to `easy` as well as `openclaw`.
 *
 * The two names must stay the SAME entry point -- an alias, not a second CLI --
 * and both must ship, so the launcher stays in `files`. The old name is not
 * dropped here: tenants, the ops rule for pods (`node /app/openclaw.mjs ...`)
 * and every script in the tree still say `openclaw`, and removing it is stage 3
 * inside a rollback window.
 *
 * The `bin` map governs npm and pnpm installs (developer machines, the public
 * installer). It does NOT put the CLI on PATH inside the tenant image: the
 * Dockerfiles symlink `/usr/local/bin/openclaw` by hand, and `/usr/local/bin/easy`
 * is ALREADY the credential broker's alias (`ln -s easy-vault`, pinned by
 * platform-tests/unit/easy-vault-packaging.test.ts, and installed the same way on bare
 * metal by scripts/install-easy-vault.sh). Who owns the bare name `easy` on a
 * tenant's PATH is a live question for the operator, so this stage claims the
 * package name only and the last case below pins that it has not been taken.
 */

const locationCandidates = [
  process.env.EASY_REPO_ROOT,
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
};

function manifest(): GatewayManifest {
  return JSON.parse(read("runtime/package.json")) as GatewayManifest;
}

describe("the gateway CLI ships under both names", () => {
  it("binds `easy` to the same entry as `openclaw`", () => {
    const bin = manifest().bin ?? {};
    expect(Object.keys(bin).sort()).toEqual(["easy", "openclaw"]);
    expect(bin.easy).toBe(bin.openclaw);
  });

  it("the shared entry exists, is a launcher, and is packaged", () => {
    const bin = manifest().bin ?? {};
    const entry = bin.easy;
    expect(entry).toBeDefined();
    const entryPath = resolve(repoRoot, "runtime", entry as string);
    expect(existsSync(entryPath)).toBe(true);
    expect(readFileSync(entryPath, "utf8").startsWith("#!")).toBe(true);
    expect(manifest().files ?? []).toContain(entry);
  });

  it("leaves `/usr/local/bin/easy` to the credential broker for now", () => {
    // Stage 1 is additive: it may not quietly take a name another shipped
    // binary already answers to. Both images link the gateway CLI as
    // `openclaw`; neither may link it as `easy` without an operator ruling on
    // who owns that name on a tenant's PATH.
    for (const dockerfile of ["Dockerfile", "runtime/Dockerfile"]) {
      const text = read(dockerfile);
      expect(text).toContain("/usr/local/bin/openclaw");
      expect(text).not.toMatch(/openclaw\.mjs\s+\/usr\/local\/bin\/easy\b/u);
    }
  });
});
