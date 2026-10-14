import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path, { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The runtime package is `player-one`, and `player-one/plugin-sdk/*` is the
 * specifier its consumers import. This file pins the package's name and CLI
 * binding, and proves that the container pre-flight resolves the bare
 * specifier through the package's own exports map.
 */

const locationCandidates = [
  process.env.PLAYER_ONE_REPO_ROOT,
  process.env.npm_config_local_prefix,
  process.env.INIT_CWD,
  process.cwd(),
  dirname(fileURLToPath(import.meta.url)),
].filter((value): value is string => Boolean(value));
const repoRoot: string = (() => {
  const found = locationCandidates
    .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
    .find((location) => existsSync(resolve(location, "Dockerfile")));
  if (!found) {
    throw new Error("could not resolve the repository root for the package name test");
  }
  return found;
})();
const read = (file: string): string => readFileSync(resolve(repoRoot, file), "utf8");

type GatewayManifest = {
  name?: string;
  bin?: Record<string, string>;
  exports?: Record<string, unknown>;
};

function manifest(): GatewayManifest {
  return JSON.parse(read("runtime/package.json")) as GatewayManifest;
}

describe("the gateway package is named player-one", () => {
  it("carries the product's package name and launches as `1p`", () => {
    const pkg = manifest();
    expect(pkg.name).toBe("player-one");
    expect(pkg.bin).toEqual({ "1p": "1p.mjs" });
  });

  it("exports the plugin SDK by relative subpath", () => {
    const subpaths = Object.keys(manifest().exports ?? {}).filter((key) => key.startsWith("./plugin-sdk/"));
    expect(subpaths.length).toBeGreaterThan(100);
    for (const key of Object.keys(manifest().exports ?? {})) {
      expect(key === "." || key.startsWith("./"), key).toBe(true);
    }
  });
});

describe("the container pre-flight", () => {
  it("resolves the bare SDK specifier by self-reference, with no node_modules link", () => {
    // The pre-flight resolves player-one/plugin-sdk/* before the gateway
    // starts. It ships at /app/deploy, inside the `player-one` package itself,
    // so Node answers the bare specifier through /app/package.json's own
    // exports map -- self-reference.
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("COPY --chown=node:node ops/deploy /app/deploy");
    expect(dockerfile).not.toMatch(/ln -sfn \/app node_modules\/player-one/u);

    // Self-reference, proven rather than assumed, on the layout the image has:
    // the package root, its exports map, and the script one directory inside it.
    const app = mkdtempSync(path.join(os.tmpdir(), "player-one-selfref-"));
    try {
      mkdirSync(path.join(app, "dist", "plugin-sdk"), { recursive: true });
      mkdirSync(path.join(app, "deploy"), { recursive: true });
      writeFileSync(
        path.join(app, "package.json"),
        JSON.stringify({
          name: manifest().name,
          version: "0.0.0",
          type: "module",
          exports: { "./plugin-sdk/state-paths": "./dist/plugin-sdk/state-paths.js" },
        }),
        "utf8",
      );
      writeFileSync(
        path.join(app, "dist", "plugin-sdk", "state-paths.js"),
        'export const PLAYER_ONE_CONFIG_FILENAME = "1p.json";\n',
        "utf8",
      );
      const probe = path.join(app, "deploy", "probe.mjs");
      writeFileSync(
        probe,
        [
          `import { PLAYER_ONE_CONFIG_FILENAME } from "${manifest().name}/plugin-sdk/state-paths";`,
          "process.stdout.write(PLAYER_ONE_CONFIG_FILENAME);",
        ].join("\n"),
        "utf8",
      );
      expect(execFileSync(process.execPath, [probe]).toString("utf8")).toBe("1p.json");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});
