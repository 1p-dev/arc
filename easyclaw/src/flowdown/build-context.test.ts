/**
 * The gateway's Docker build stage must be able to see every directory the
 * gateway's own sources import, and everything easyclaw/src imports must be
 * inside the easyclaw package.
 *
 * Both halves exist because of deploy 40. `easyclaw/src/flowdown/store/runs.ts`
 * imported the Flowdown compiler library from the repository root; the mai
 * gateway build failed with TS6059 -- easyclaw's tsconfig sets `outDir` with no
 * explicit `rootDir`, so TypeScript infers the package as the root and refuses
 * a source file outside it. Every local check had passed, for two reasons this
 * file now guards against:
 *
 *   - the ladder ran `node_modules/.bin/tsgo`, which resolves to
 *     @typescript/native-preview and does NOT report TS6059, while the host
 *     runs `pnpm tsgo` -> @typescript/native (typescript 7.0.2), which does.
 *     Two TypeScript builds are installed side by side; only the second is the
 *     one that ships. A lane's typecheck must be `pnpm typecheck`.
 *   - nothing asserted the invariant itself.
 *
 * The library lives at `easyclaw/src/flowdown/lib` now, so the answer to
 * "which outside directories does the stage need?" is: none. That is what the
 * cases below hold in place.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const EASYCLAW = path.join(REPO, "easyclaw");

/** The `easyclaw-build` stage: from its FROM line to the next FROM. */
function easyclawBuildStage(): string {
  const text = fs.readFileSync(path.join(REPO, "Dockerfile"), "utf-8");
  const start = text.indexOf("AS easyclaw-build");
  expect(start, "no easyclaw-build stage in the Dockerfile").toBeGreaterThan(-1);
  const next = text.indexOf("\nFROM ", start);
  return text.slice(start, next === -1 ? undefined : next);
}

/**
 * Relative specifiers in easyclaw/src that resolve OUTSIDE the easyclaw
 * package, by resolved path rather than by matching the specifier's text: a
 * sibling import carries no directory name and text matching walks past it.
 */
function outOfPackageImports(): { file: string; specifier: string; target: string }[] {
  // --cached AND --others: tracked files plus untracked-but-not-ignored ones.
  // Tracked-only is blind exactly when it matters -- a series that ADDS the
  // first out-of-package import has not committed it yet, so the census would
  // pass vacuously on the run that most needs it (caught in series 17e).
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "easyclaw/src"],
    {
      cwd: REPO,
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
    },
  )
    .split("\0")
    .filter((name) => /\.(ts|tsx|mts|mjs|cjs)$/.test(name));
  expect(files.length, "git ls-files found no easyclaw sources").toBeGreaterThan(500);

  const specifier = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;
  const found: { file: string; specifier: string; target: string }[] = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(REPO, file), "utf-8");
    specifier.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = specifier.exec(source))) {
      const target = path.resolve(path.dirname(path.join(REPO, file)), match[1]);
      if (!target.startsWith(EASYCLAW + path.sep)) {
        found.push({ file, specifier: match[1], target: path.relative(REPO, target) });
      }
    }
  }
  return found;
}

/**
 * Top-level repository directories the build stage puts in the container.
 * Just the package: `COPY easyclaw/ ./` is the whole of it.
 */
const COPIED_INTO_THE_STAGE = new Set(["easyclaw"]);

describe("the easyclaw-build stage carries what easyclaw/src imports", () => {
  it("needs no source directory outside the easyclaw package", () => {
    // The stage is `COPY easyclaw/ ./` and nothing else. It stayed that way by
    // moving the compiler library inside the package rather than by teaching
    // the image about a second directory -- one copy fewer in three images.
    const stage = easyclawBuildStage();
    expect(stage).toMatch(/^COPY easyclaw\/ \.\/$/m);
    expect(stage).not.toMatch(/^COPY flowdown/m);
  });

  it("every out-of-package import from easyclaw/src lands in a copied directory", () => {
    const offenders = outOfPackageImports().filter((entry) => {
      // .dockerignore drops easyclaw/**/*.test.ts from the build context, so a
      // test file never reaches the stage and cannot break it.
      if (/\.test\.tsx?$/.test(entry.file)) return false;
      return !COPIED_INTO_THE_STAGE.has(entry.target.split(path.sep)[0]);
    });
    expect(
      offenders,
      "these reach outside easyclaw/ into a directory the build stage does not copy; " +
        "they build on a dev checkout and fail in the image",
    ).toEqual([]);
  });

  it("no gateway source file is invisible to git", () => {
    // The root .gitignore carries `build/` for build output, and it matches at
    // ANY depth -- so `easyclaw/src/<domain>/build/` is ignored too. A module
    // moved there type-checks, bundles and passes every suite from the working
    // tree, and is then simply absent from the commit: the seam and its
    // consumers land importing a file that is not in the repository. Caught
    // once, on `easyclaw/src/flowdown/build/acceptance.ts`, which is why this
    // chunk's layer is `builds/`.
    //
    // Only NEW files are at risk (gitignore does not affect tracked ones),
    // which is exactly what --others --ignored lists.
    const ignored = execFileSync(
      "git",
      ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "easyclaw/src"],
      { cwd: REPO, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
    )
      .split("\0")
      .filter(Boolean)
      // node_modules under src is jiti's compile cache, ignored on purpose.
      .filter((name) => !name.includes("/node_modules/"))
      .filter((name) => /\.(ts|tsx|mts|mjs|cjs|js|json)$/.test(name));
    expect(ignored, "these easyclaw/src files are gitignored and would never be committed").toEqual(
      [],
    );
  });

  it("control: the census finds the one known escape, so an empty result means something", () => {
    // src/gateway/session-reader-contract.test.ts imports the search-indexer's
    // shape checker. It is exempt (a test file, dockerignored) but it must be
    // FOUND, or the assertion above is passing on a census that sees nothing.
    const all = outOfPackageImports();
    expect(all.length).toBeGreaterThan(0);
    expect(all.some((entry) => entry.target.startsWith("services/"))).toBe(true);
  });
});
