import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Things that must not follow the GitHub repository's name or pull from the
 * private `1p-dev/1p` container namespace. The repository is now 1p-dev/arc:
 * it was renamed from 1p-dev/1p on 2026-11-18, and the name can change again.
 */
const REPO = path.resolve(__dirname, "..", "..");
const read = (file: string): string => readFileSync(path.join(REPO, file), "utf8");

describe("Dockerfile vault-bin reference", () => {
  it("the Dockerfile builds the vault broker in-tree without pulling the private vault-bin image", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS player-one-vault-bin");
    expect(dockerfile).not.toContain("FROM ghcr.io/1p-dev/1p/vault-bin:");
    expect(dockerfile).not.toContain("PLAYER_ONE_VAULT_SHA");
  });
});
