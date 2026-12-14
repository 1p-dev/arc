import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Things that must not follow the GitHub repository's name. The repository
 * is now 1p-dev/arc: it was renamed from 1p-dev/1p on 2026-11-18, and the
 * name can change again.
 *
 * The mai CI runner scripts call GitHub's API for the repository's runners.
 * GitHub answers a renamed repository's old name with a 301, and a curl that
 * does not follow it (ci-runners.sh) mints no runner, so the battery would
 * queue for ever. They name the repository by its numeric id.
 */
const REPO = path.resolve(__dirname, "..", "..");
const read = (file: string): string => readFileSync(path.join(REPO, file), "utf8");
const HAS_CI_RUNNER = existsSync(path.join(REPO, "ops/ci-runner/ci-runners.sh"));

describe("Dockerfile vault-bin reference", () => {
  it("the Dockerfile pulls the vault-bin image from the path the workflow pushes to", () => {
    expect(read("Dockerfile")).toContain("FROM ghcr.io/1p-dev/1p/vault-bin:${PLAYER_ONE_VAULT_SHA}");
  });
});

describe.skipIf(!HAS_CI_RUNNER)("the CI runner scripts address the repository by id, not name", () => {
  for (const file of ["ops/ci-runner/ci-runners.sh", "ops/ci-runner/mai.sh"]) {
    it(`${file} uses /repositories/<id>/actions/runners`, () => {
      const code = read(file)
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
      expect(code).toMatch(/^REPO_ID=1409502364$/m);
      expect(code).toContain("repositories/$REPO_ID/actions/runners");
      // No name-based path is left beside the id-based ones (actions/runner is another repository).
      expect(code).not.toMatch(/\/?repos\/(?!actions\/runner\/)/);
      expect(code).not.toMatch(/\$\{?REPO\b(?!_ID)/);
    });
  }
});

describe.skipIf(!HAS_CI_RUNNER)("the build box's minter addresses each repository by id too", () => {
  it("ci-box-minter.sh calls /repositories/<id>/ only, and its example config holds ids", () => {
    const code = read("ops/ci-runner/ci-box-minter.sh")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    expect(code).toContain("/repositories/$id/actions/runners");
    // No GitHub call by name (the NAS checkout's own path, ~/repos/1p, is not one).
    expect(code).not.toMatch(/(api\.github\.com|API_ROOT)\/repos\//);
    const conf = read("ops/ci-runner/box.conf.example")
      .split("\n")
      .filter((line) => line.trim() && !/^\s*#/.test(line));
    expect(conf.length).toBeGreaterThan(0);
    for (const line of conf) expect(line).toMatch(/^1409502364 /);
  });
});
