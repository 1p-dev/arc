import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Things that must not follow the GitHub repository's name. The repository
 * is now 1p-dev/arc: it was renamed from 1p-dev/1p on 2026-11-18, and the
 * name can change again.
 *
 * The five image workflows push to ghcr.io/1p-dev/1p/<name>, which the
 * platform, the Helm values, the k8s manifests and the Dockerfile pull. They
 * once derived the path from github.repository, so the rename would have
 * moved every image to a path nothing pulls from. The name is pinned, and
 * keeps the old repository name on purpose; the Dockerfile's vault-bin pull
 * is checked against it.
 *
 * The mai CI runner scripts call GitHub's API for the repository's runners.
 * GitHub answers a renamed repository's old name with a 301, and a curl that
 * does not follow it (ci-runners.sh) mints no runner, so the battery would
 * queue for ever. They name the repository by its numeric id.
 */
const REPO = path.resolve(__dirname, "..", "..");
const read = (file: string): string => readFileSync(path.join(REPO, file), "utf8");

const IMAGES = [
  ["gateway-build.yml", "gateway"],
  ["ui-build.yml", "ui"],
  ["voice-bot-build.yml", "voice-bot"],
  ["search-indexer-build.yml", "search-indexer"],
  ["player-one-vault-build.yml", "vault-bin"],
] as const;

describe("image workflows pin their ghcr path", () => {
  for (const [file, name] of IMAGES) {
    it(`${file} publishes ghcr.io/1p-dev/1p/${name} whatever the repository is called`, () => {
      const text = read(`.github/workflows/${file}`);
      expect(text).toMatch(new RegExp(`^ {2}IMAGE_NAME: 1p-dev/1p/${name}$`, "m"));
      expect(text).toMatch(/^ {2}REGISTRY: ghcr\.io$/m);
      expect(text).not.toMatch(/^\s*IMAGE_NAME:.*github\.repository/m);
    });
  }

  it("the Dockerfile builds the vault broker in-tree without pulling the private vault-bin image", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS player-one-vault-bin");
    expect(dockerfile).not.toContain("FROM ghcr.io/1p-dev/1p/vault-bin:");
  });
});

describe("the CI runner scripts address the repository by id, not name", () => {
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

describe("the build box's minter addresses each repository by id too", () => {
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
