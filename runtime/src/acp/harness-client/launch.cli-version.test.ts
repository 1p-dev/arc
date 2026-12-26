import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HarnessDefinition, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import { harnessAdapterLaunch } from "./launch.js";

/**
 * A launch of a harness's own CLI on this installation checks the copy it would start against the definition's minimum
 * version: below it, the refusal names the version found, the minimum and what to install.
 */

// Only the test's own install is found, whatever the machine has.
const definition: HarnessDefinition = { ...KIMI_HARNESS, install: { ...KIMI_HARNESS.install, binaryPaths: [] } };
const { minVersion, version: pinned, npmPackage } = KIMI_HARNESS.install;

let prefix: string;

/** A CLI laid out as `npm i -g` leaves it: `bin/kimi` linked to the package's own file. */
function installCli(version: string): void {
  const pkg = path.join(prefix, "lib", "node_modules", ...npmPackage.split("/"));
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: npmPackage, version }));
  fs.writeFileSync(path.join(pkg, "main.mjs"), "");
  fs.mkdirSync(path.join(prefix, "bin"));
  fs.symlinkSync(path.join(pkg, "main.mjs"), path.join(prefix, "bin", "kimi"));
}

function launch(onComputer = false) {
  return harnessAdapterLaunch({
    definition,
    cwd: "/work",
    sourceEnv: { PATH: "/nonexistent-bin", NPM_CONFIG_PREFIX: prefix },
    ...(onComputer ? { onComputer: true } : {}),
  });
}

beforeEach(() => {
  prefix = fs.mkdtempSync(path.join(os.tmpdir(), "harness-launch-cli-"));
});

afterEach(() => {
  fs.rmSync(prefix, { recursive: true, force: true });
});

describe("a launch on a CLI below its definition's minimum version", () => {
  it("is refused with the version, the minimum and the install", () => {
    installCli("0.36.1");
    let caught: unknown;
    try {
      launch();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    const message = (caught as Error).message;
    expect(message).toContain("is version 0.36.1");
    expect(message).toContain(`needs ${minVersion} or later`);
    expect(message).toContain(`Install ${npmPackage}@${pinned} over it`);
    expect(message).toMatch(/then send again\.$/u);
    expect(message).not.toContain("harness_setup");
  });

  it.each([minVersion, pinned, "not-a-version"])("starts the copy found at %s", (version) => {
    installCli(version);
    expect(launch().command).toBe(path.join(prefix, "bin", "kimi"));
  });

  it("does not judge a paired computer's session by this installation's CLI", () => {
    installCli("0.36.1");
    expect(launch(true).command).toBe("kimi");
  });
});
