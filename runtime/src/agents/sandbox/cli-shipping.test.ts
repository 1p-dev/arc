// The sandbox CLI has to be IN the package, not merely in the repository.
//
// `/usr/local/bin/sandbox-agent` provisions every sandboxed agent, and
// `cli-install.ts` is the only thing that keeps a bare-metal host's copy in
// step with the build. That reconcile compares the shipped copy against the
// host copy -- so with nothing shipped it has no copy to compare, answers
// "unavailable", and (before this series) said nothing at all. mai ran an
// Aug-19 CLI against a 2026-09 runtime for weeks with no line anywhere saying
// so; #669's fast path was in the repository and not on the box.
//
// The plugin bundle used to carry the script into the deploy. The plugin was
// retired, and nothing took the job over. These are the four places that make
// the copy travel, each of which is invisible to every other check:
//
//   1. the build step that puts it in dist/,
//   2. both build chains running that step (the image runs `build:docker`),
//   3. the image's runtime-build stage having the source to copy at all,
//   4. release-check refusing a tarball without it (runtime/test/release-check).

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copySandboxCli, getSandboxCliAssetPath } from "../../../scripts/copy-sandbox-cli.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const repoRoot = path.resolve(packageRoot, "..");

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sandbox-cli-ship-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeSource(text: string): string {
  const dir = path.join(root, "runtime", "scripts");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "sandbox-agent.sh");
  writeFileSync(file, text);
  return file;
}

describe("the copy into dist", () => {
  it("reads the package's own script and writes dist/sandbox-agent.sh", () => {
    const { source, destination } = getSandboxCliAssetPath(path.join(root, "runtime"));
    expect(source).toBe(path.join(root, "runtime", "scripts", "sandbox-agent.sh"));
    expect(destination).toBe(path.join(root, "runtime", "dist", "sandbox-agent.sh"));
  });

  it("copies the script byte for byte, executable", async () => {
    const text = "#!/usr/bin/env bash\n# a sandbox CLI\nexit 0\n";
    writeSource(text);

    const paths = getSandboxCliAssetPath(path.join(root, "runtime"));
    await copySandboxCli(paths);

    expect(readFileSync(paths.destination, "utf8")).toBe(text);
    // `install -m 755` on the host copy is a separate step; the shipped copy
    // still has to be executable, because a source checkout runs it in place.
    expect(statSync(paths.destination).mode & 0o111).toBe(0o111);
  });

  it("refuses to ship something that is not a script", async () => {
    writeSource("this is not a shell script\n");
    await expect(copySandboxCli(getSandboxCliAssetPath(path.join(root, "runtime")))).rejects.toThrow(
      /Sandbox CLI asset is not a script/,
    );
  });

  it("fails loudly when the source is absent, rather than shipping nothing", async () => {
    // If the source ever goes missing from the package, this step must break
    // the build -- a skip would ship the silent-unavailable runtime again.
    await expect(copySandboxCli(getSandboxCliAssetPath(path.join(root, "runtime")))).rejects.toThrow();
  });
});

describe("the package ships it", () => {
  it("carries the real CLI at the source path both installers read", () => {
    const text = readFileSync(getSandboxCliAssetPath().source, "utf8");
    expect(text.startsWith("#!")).toBe(true);
    expect(text).toContain("cmd_agent_create");
  });

  it("runs the copy in BOTH build chains -- the image runs build:docker", () => {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      files: string[];
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.build).toContain("scripts/copy-sandbox-cli.ts");
    expect(pkg.scripts["build:docker"]).toContain("scripts/copy-sandbox-cli.ts");
    // `files` carries dist/ wholesale, which is what makes the copy reach npm.
    // Named here so a `files` rewrite that drops dist/ fails on this line
    // rather than on a boot three deploys later.
    expect(pkg.files).toContain("dist/");
  });
});

describe("the image", () => {
  const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
  const lines = dockerfile.split("\n");

  it("gives the runtime-build stage the script through the package COPY", () => {
    // The script is package-internal now (runtime/scripts), so `COPY runtime/`
    // is its only delivery into the build stage and it must land before the
    // build step that reads it. The old mirrored COPY out of the plugin package
    // is gone, and must not come back: a second source is a second truth.
    const copyAt = lines.findIndex((line) => line.startsWith("COPY runtime/ ./"));
    expect(copyAt, "the runtime-build stage has no source for copy-sandbox-cli").toBeGreaterThan(-1);

    const buildAt = lines.findIndex((line) => line.includes("pnpm build:docker"));
    expect(buildAt).toBeGreaterThan(-1);
    expect(copyAt, "the COPY must precede the build that reads it").toBeLessThan(buildAt);

    expect(dockerfile).not.toMatch(/^COPY .*\bplugin\/.*sandbox-agent\.sh/mu);
  });

  it("still bakes /usr/local/bin/sandbox-agent (the container's own delivery)", () => {
    // Control: the image path is untouched by this series. A container arrives
    // with the CLI already installed, so its reconcile is hash-equal and quiet.
    expect(dockerfile).toContain("COPY runtime/scripts/sandbox-agent.sh /usr/local/bin/sandbox-agent");
    expect(dockerfile).toContain("COPY runtime/scripts/runtime-principal.sh /usr/local/bin/runtime-principal");
  });
});
