import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const TARBALL_REL = "vendor/sheetjs/xlsx-0.20.3.tgz";
const TARBALL_PATH = path.join(REPO_ROOT, TARBALL_REL);
const EXPECTED_FILE_SPEC = `file:../${TARBALL_REL}`;

function computeTarballDigests(filePath: string): { sri: string; hex: string } {
  const bytes = readFileSync(filePath);
  return {
    sri: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    hex: createHash("sha512").update(bytes).digest("hex"),
  };
}

describe("vendored SheetJS (xlsx) tarball", () => {
  it("ships the vendored tarball in the repository and build context", () => {
    expect(existsSync(TARBALL_PATH)).toBe(true);
    const ignoreLines = readFileSync(path.join(REPO_ROOT, ".dockerignore"), "utf-8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(ignoreLines).not.toContain("vendor/");
    expect(ignoreLines).not.toContain("vendor");
    expect(ignoreLines).not.toContain("*.tgz");
    expect(ignoreLines).not.toContain("**/*.tgz");
  });

  it("pins ui/package.json and ui/package-lock.json to the local file: tarball with matching sha512 and zero CDN refs", () => {
    const { sri } = computeTarballDigests(TARBALL_PATH);
    const uiPkgRaw = readFileSync(path.join(REPO_ROOT, "ui/package.json"), "utf-8");
    const uiLockRaw = readFileSync(path.join(REPO_ROOT, "ui/package-lock.json"), "utf-8");

    expect(uiPkgRaw).not.toContain("cdn.sheetjs.com");
    expect(uiLockRaw).not.toContain("cdn.sheetjs.com");

    const uiPkg = JSON.parse(uiPkgRaw) as { dependencies?: Record<string, string> };
    expect(uiPkg.dependencies?.xlsx).toBe(EXPECTED_FILE_SPEC);

    const uiLock = JSON.parse(uiLockRaw) as {
      packages?: Record<
        string,
        {
          dependencies?: Record<string, string>;
          resolved?: string;
          integrity?: string;
          license?: string;
        }
      >;
    };
    expect(uiLock.packages?.[""]?.dependencies?.xlsx).toBe(EXPECTED_FILE_SPEC);
    expect(uiLock.packages?.["node_modules/xlsx"]?.resolved).toBe(EXPECTED_FILE_SPEC);
    expect(uiLock.packages?.["node_modules/xlsx"]?.integrity).toBe(sri);
    expect(uiLock.packages?.["node_modules/xlsx"]?.license).toBe("Apache-2.0");
  });

  it("records SheetJS Apache-2.0 attribution, path, and sha512 in NOTICE and vendor/sheetjs/README.md", () => {
    const { sri, hex } = computeTarballDigests(TARBALL_PATH);
    const notice = readFileSync(path.join(REPO_ROOT, "NOTICE"), "utf-8");
    expect(notice).toContain("SheetJS");
    expect(notice).toContain("Apache License, Version 2.0");
    expect(notice).toContain(TARBALL_REL);
    expect(notice).toContain(sri);

    const readme = readFileSync(path.join(REPO_ROOT, "vendor/sheetjs/README.md"), "utf-8");
    expect(readme).toContain(sri);
    expect(readme).toContain(hex);
    expect(readme).toContain("Apache License, Version 2.0");
  });

  it("copies the vendored tarball into Dockerfile.ui before npm ci", () => {
    const dockerfileUi = readFileSync(path.join(REPO_ROOT, "Dockerfile.ui"), "utf-8");
    const copyIndex = dockerfileUi.indexOf(`COPY ${TARBALL_REL} /build/${TARBALL_REL}`);
    const npmCiIndex = dockerfileUi.indexOf("npm ci");
    expect(copyIndex).toBeGreaterThan(-1);
    expect(npmCiIndex).toBeGreaterThan(copyIndex);
  });
});
