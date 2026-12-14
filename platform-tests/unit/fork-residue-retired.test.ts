/**
 * Fork residue and retired upstream documents in `runtime/` stay gone
 * (D-1201, T-1591e4b31c1c), while the required upstream MIT attribution
 * (`runtime/LICENSE`, root `LICENSE` and `NOTICE`) and root `SECURITY.md` stay.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");

const RETIRED_RUNTIME_FILES = [
  "runtime/fly.toml",
  "runtime/fly.private.toml",
  "runtime/render.yaml",
  "runtime/setup-podman.sh",
  "runtime/docker-setup.sh",
  "runtime/docker-compose.yml",
  "runtime/FORK-CHANGES.md",
  "runtime/G1-PATCHES.md",
  "runtime/SECURITY.md",
] as const;

const KEPT_ROOT_AND_ATTRIBUTION_FILES = [
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "runtime/LICENSE",
] as const;

describe("runtime fork residue is retired", () => {
  it("tracks none of the deleted fork-residue files", () => {
    const tracked = execFileSync(
      "git",
      ["-C", repoRoot, "ls-files", "--", ...RETIRED_RUNTIME_FILES],
      { maxBuffer: 1024 * 1024 },
    )
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    expect(tracked).toEqual([]);
  });

  it("leaves none of the deleted files on disk", () => {
    const present = RETIRED_RUNTIME_FILES.filter((file) => existsSync(path.join(repoRoot, file)));
    expect(present).toEqual([]);
  });

  it("keeps the root security policy and upstream licence attribution", () => {
    for (const file of KEPT_ROOT_AND_ATTRIBUTION_FILES) {
      expect(existsSync(path.join(repoRoot, file)), `${file} must remain present`).toBe(true);
    }
  });
});
