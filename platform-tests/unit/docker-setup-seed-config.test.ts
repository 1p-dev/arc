import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * What the container seed IS, and what its basename is worth.
 *
 * `plugin/scripts/docker-setup.mjs` copies `SEED_CONFIG` into `CONFIG_FILE` on
 * a tenant's first boot. The two names are independent facts:
 *
 *   - the DESTINATION's name is the canon's. `resolveContainerConfigFile()`
 *     asks `resolveConfigFilenameIn` and a genuinely fresh install is born on
 *     `easy.json` (pinned next door in `docker-setup-config-name.test.ts`).
 *   - the SOURCE's name is only the name of a file inside the image, and the
 *     image copies the DIRECTORY (`COPY ops/deploy /app/deploy`), so nothing
 *     between the repository and the running container spells the basename.
 *
 * That is why the seed could be renamed to `easy.json` on 2026-09-03 while the
 * live config filename stayed a resolver decision. These pins hold the two
 * halves of it: the constant and the shipped file agree, and no COPY line in
 * either Dockerfile makes the basename load-bearing again.
 *
 * `HOME_CONFIG_FILE` is the deliberate exception and is pinned to the OLD name:
 * it does not name a file this repository ships, it names the file that EXISTS
 * on a 171-era tenant's home tree, which the state-tree merge reads from.
 * Renaming that one would point the merge at nothing.
 */

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), "utf8");

const dockerSetup = read("plugin/scripts/docker-setup.mjs");

/** The literal a `const NAME = "..."` declaration holds. */
function constantIn(source: string, name: string): string {
  const m = source.match(new RegExp(`const ${name} = "([^"]+)"`, "u"));
  expect(m, `docker-setup.mjs declares no string constant ${name}`).toBeTruthy();
  return m![1];
}

/** Every `/app/...` destination a Dockerfile copies out of the build context. */
function contextCopies(dockerfile: string): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const line of read(dockerfile).split("\n")) {
    const m = line.match(/^COPY\s+(?:--chown=\S+\s+)?([^\s-][^\s]*)\s+(\/app\/[^\s]+)\s*$/);
    if (m) out.push({ from: m[1], to: m[2] });
  }
  return out;
}

describe("the container seed config", () => {
  it("names a file this repository actually ships", () => {
    const seed = constantIn(dockerSetup, "SEED_CONFIG");
    expect(seed.startsWith("/app/deploy/"), seed).toBe(true);
    const shipped = path.posix.join("ops/deploy", path.posix.basename(seed));
    expect(existsSync(path.join(repoRoot, shipped)), `${seed} -> ${shipped} is not in the tree`).toBe(
      true,
    );
    expect(() => JSON.parse(read(shipped))).not.toThrow();
    // The control: the check above can fail. A basename the seed does NOT use
    // is absent, so "the file is there" is a fact about this seed rather than
    // about `ops/deploy` answering yes to everything.
    expect(existsSync(path.join(repoRoot, "ops/deploy/not-the-seed.json"))).toBe(false);
  });

  it("is copied as a directory, so its basename is nobody's contract", () => {
    // Both the production image and the boot-matrix harness take the whole
    // `ops/deploy` tree. A COPY naming one file under it would make the seed's
    // basename load-bearing again, which is exactly the assumption the
    // 2026-09-03 rename retired.
    for (const dockerfile of ["Dockerfile", "scripts/boot-matrix/Dockerfile"]) {
      const copies = contextCopies(dockerfile);
      expect(copies, dockerfile).toContainEqual({ from: "ops/deploy", to: "/app/deploy" });
      const named = copies.filter((c) => c.from.startsWith("ops/deploy/"));
      expect(named, `${dockerfile} names a file under ops/deploy: ${JSON.stringify(named)}`).toEqual(
        [],
      );
    }
  });

  it("keeps the legacy HOME config under the name a 171-era tenant has", () => {
    // Not a seed and not ours to rename: this is the file the state-tree merge
    // finds in `~/.openclaw` on an existing install. The name is the tenant's.
    expect(dockerSetup).toMatch(/const HOME_CONFIG_FILE = path\.join\(CONFIG_DIR, "openclaw\.json"\)/u);
  });

  it("copies the seed only when the destination is missing", () => {
    // The seed must never overwrite a live tenant's config. Pinned here beside
    // the name because it is the other half of what makes the rename safe: a
    // tenant that already has a config never reads the seed at all.
    expect(dockerSetup).toMatch(/copyFileAtomicMissingOnly\(SEED_CONFIG, CONFIG_FILE\)/u);
  });
});
