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
