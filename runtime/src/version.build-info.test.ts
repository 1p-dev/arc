/**
 * `dist/build-info.json` reports the version that will be deployed.
 *
 * Abnormality 4 of the 0.3.208 shakedown of tenant-1a2b3c4e: the tenant's
 * `build-info.json` read `version: "0.0.0"` while the CLI banner and `status`
 * both said 0.3.208. The commit was right, so the build was still provable --
 * but a version field reading 0.0.0 misleads anyone checking a build from disk.
 *
 * The cause is ordering, not the value: the image build stamps the release over
 * `package.json`'s sentinel, and it did so AFTER `pnpm build:docker`, which is
 * where `write-build-info.ts` reads it.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILD_INFO_VERSION_ENV, resolveBuildInfoVersion } from "./version.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("resolveBuildInfoVersion", () => {
  it("takes the stamped package version when the build path stamps before building", () => {
    expect(resolveBuildInfoVersion({ env: {}, packageVersion: "0.3.208" })).toBe("0.3.208");
  });

  it("takes the deploy stamp when the build cannot see the stamped package.json", () => {
    // The bare-metal path stamps a STAGED copy, so it passes the same value here.
    expect(
      resolveBuildInfoVersion({
        env: { [BUILD_INFO_VERSION_ENV]: "0.3.208-dev.202609081200.53d8aaa8d" },
        packageVersion: "0.0.0",
      }),
    ).toBe("0.3.208-dev.202609081200.53d8aaa8d");
  });

  it("prefers the deploy stamp over a package version that is also stamped", () => {
    expect(resolveBuildInfoVersion({ env: { [BUILD_INFO_VERSION_ENV]: "0.3.209" }, packageVersion: "0.3.208" })).toBe(
      "0.3.209",
    );
  });

  it("ignores a sentinel or blank stamp rather than recording it", () => {
    expect(resolveBuildInfoVersion({ env: { [BUILD_INFO_VERSION_ENV]: "0.0.0" }, packageVersion: "0.3.208" })).toBe(
      "0.3.208",
    );
    expect(resolveBuildInfoVersion({ env: { [BUILD_INFO_VERSION_ENV]: "   " }, packageVersion: "0.3.208" })).toBe(
      "0.3.208",
    );
  });

  it("keeps 0.0.0 for a build nothing stamped", () => {
    expect(resolveBuildInfoVersion({ env: {}, packageVersion: "0.0.0" })).toBe("0.0.0");
    expect(resolveBuildInfoVersion({ env: {}, packageVersion: null })).toBeNull();
  });
});

describe("the image builds stamp the version before they build", () => {
  // The ordering IS the fix: write-build-info.ts reads package.json, so a stamp
  // that lands after `pnpm build:docker` records the sentinel.
  for (const dockerfile of ["Dockerfile", path.join("scripts", "boot-matrix", "Dockerfile")]) {
    it(`${dockerfile} stamps package.json first`, () => {
      const text = fs.readFileSync(path.join(repoRoot, dockerfile), "utf8");
      const stampAt = text.indexOf("version stamped:");
      const buildAt = text.indexOf("pnpm build:docker");
      expect(stampAt).toBeGreaterThan(-1);
      expect(buildAt).toBeGreaterThan(-1);
      expect(stampAt).toBeLessThan(buildAt);
    });
  }

  it("the bare-metal deploy hands its stamp and commit to the build instead", () => {
    // That path stamps a staged copy the build never reads, so ordering alone
    // cannot fix it; it exports both PLAYER_ONE_BUILD_VERSION and GIT_COMMIT
    // before build:docker so write-build-info.ts never re-reads a checkout HEAD
    // that moved mid-build (T-2601df45d2ee).
    const text = fs.readFileSync(path.join(repoRoot, "scripts", "deploy", "remote", "build-on-host.sh"), "utf8");
    const exportVersionAt = text.indexOf(`export ${BUILD_INFO_VERSION_ENV}=`);
    const exportCommitAt = text.indexOf("export GIT_COMMIT=");
    const buildAt = text.indexOf("pnpm build:docker ||");
    expect(exportVersionAt).toBeGreaterThan(-1);
    expect(exportCommitAt).toBeGreaterThan(-1);
    expect(buildAt).toBeGreaterThan(-1);
    expect(exportVersionAt).toBeLessThan(buildAt);
    expect(exportCommitAt).toBeLessThan(buildAt);
  });
});
