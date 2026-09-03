import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizeBundledManifestForRuntimeInstall } from "../scripts/stage-bundled-plugin-runtime-deps.mjs";

/**
 * Before `npm install` stages a bundled extension's runtime dependencies into
 * dist/extensions/<id>/node_modules, the extension's link to the runtime has to
 * go: npm understands neither `workspace:*` nor the peer range, and the runtime
 * is resolved at runtime through the image's node_modules links, never
 * installed. The gateway is `easy` since the rename (R1 step 4) and was
 * `openclaw` before; the strip must recognise both, because the first image
 * build after the rename failed exactly here.
 */

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function manifestDir(manifest: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-stage-runtime-deps-"));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

describe("sanitizeBundledManifestForRuntimeInstall", () => {
  for (const name of ["easy", "openclaw"]) {
    it(`strips the gateway link named ${name} from every section and keeps the rest`, () => {
      const dir = manifestDir({
        name: "@openclaw/discord",
        dependencies: { "discord-api-types": "^0.38.0" },
        devDependencies: { [name]: "workspace:*", vitest: "^3.0.0" },
        peerDependencies: { [name]: ">=2026.3.22", zod: "^4.0.0" },
        peerDependenciesMeta: { [name]: { optional: true } },
      });

      sanitizeBundledManifestForRuntimeInstall(dir);

      expect(readManifest(dir)).toEqual({
        name: "@openclaw/discord",
        dependencies: { "discord-api-types": "^0.38.0" },
        devDependencies: { vitest: "^3.0.0" },
        peerDependencies: { zod: "^4.0.0" },
      });
    });
  }

  it("strips both names when a manifest carries both", () => {
    const dir = manifestDir({
      name: "@openclaw/matrix",
      dependencies: { "matrix-js-sdk": "^1.0.0" },
      devDependencies: { easy: "workspace:*", openclaw: "workspace:*" },
      peerDependencies: { easy: ">=2026.3.22", openclaw: ">=2026.3.22" },
      peerDependenciesMeta: { easy: { optional: true }, openclaw: { optional: true } },
    });

    sanitizeBundledManifestForRuntimeInstall(dir);

    expect(readManifest(dir)).toEqual({
      name: "@openclaw/matrix",
      dependencies: { "matrix-js-sdk": "^1.0.0" },
    });
  });

  it("leaves a manifest without the gateway link byte-identical", () => {
    const dir = manifestDir({
      name: "@openclaw/acpx",
      dependencies: { "@agentclientprotocol/sdk": "^0.20.0" },
      devDependencies: { vitest: "^3.0.0" },
    });
    const manifestPath = path.join(dir, "package.json");
    const before = fs.readFileSync(manifestPath, "utf8");
    const mtimeBefore = fs.statSync(manifestPath).mtimeMs;

    sanitizeBundledManifestForRuntimeInstall(dir);

    expect(fs.readFileSync(manifestPath, "utf8")).toBe(before);
    expect(fs.statSync(manifestPath).mtimeMs).toBe(mtimeBefore);
  });
});
