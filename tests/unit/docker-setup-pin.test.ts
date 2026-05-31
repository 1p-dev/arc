import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { pinBundledPlugins } from "../../plugin/scripts/pin-bundled-plugins.mjs";

// Unit coverage for the issue #76 guard: the image-bundled plugin must always
// win over any stale copy left on the PVC by a failed upgrade. See
// plugin/scripts/pin-bundled-plugins.mjs.

let root: string;
let imageRoot: string;
let discoveryRoot: string;
let configFile: string;
let bundledRoots: string[];

function writePlugin(dir: string, id: string, commit?: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "openclaw.plugin.json"), JSON.stringify({ id, version: "0.0.0" }));
  if (commit) {
    writeFileSync(join(dir, "build-info.json"), JSON.stringify({ version: "1", commit, builtAt: "2026-05-29" }));
  }
}

function readConfig() {
  return JSON.parse(readFileSync(configFile, "utf-8"));
}

function run() {
  pinBundledPlugins({ configFile, bundledRoots, discoveryRoots: [discoveryRoot] });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pin-bundled-"));
  imageRoot = join(root, "app");
  discoveryRoot = join(root, "extensions");
  configFile = join(root, "openclaw.json");

  // The image ships team-orchestration only; email/easy-models absent here to
  // prove the guard ignores ids not present in the image.
  writePlugin(join(imageRoot, "team-orchestration"), "team-orchestration", "aac25d0");
  bundledRoots = ["team-orchestration", "email", "easy-models"].map((id) => join(imageRoot, id));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("pinBundledPlugins", () => {
  it("drops a stale load.paths copy that shadows a bundled id and keeps the canonical path", () => {
    const stale = join(root, "stale", "team-orchestration"); // the May-5 PVC copy
    writePlugin(stale, "team-orchestration", "27b2a77");

    writeFileSync(
      configFile,
      JSON.stringify({
        plugins: {
          load: { paths: [stale, "/app/whatsapp"] },
        },
      }),
    );

    run();

    const paths = readConfig().plugins.load.paths;
    expect(paths).not.toContain(stale);
    expect(paths).toContain(join(imageRoot, "team-orchestration"));
    expect(paths).toContain("/app/whatsapp"); // unrelated path preserved
  });

  it("de-dupes and ensures the canonical path is present even if absent", () => {
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: ["/app/whatsapp"] } } }));

    run();

    const paths = readConfig().plugins.load.paths;
    expect(paths.filter((p: string) => p === join(imageRoot, "team-orchestration"))).toHaveLength(1);
  });

  it("drops install records for bundled ids", () => {
    writeFileSync(
      configFile,
      JSON.stringify({
        plugins: {
          load: { paths: [join(imageRoot, "team-orchestration")] },
          installs: {
            "team-orchestration": { source: "npm", installPath: "/home/node/.openclaw/extensions/team-orchestration" },
            "some-operator-plugin": { source: "npm" },
          },
        },
      }),
    );

    run();

    const installs = readConfig().plugins.installs;
    expect(installs["team-orchestration"]).toBeUndefined();
    expect(installs["some-operator-plugin"]).toBeDefined(); // operator install untouched
  });

  it("quarantines (moves, not deletes) a stale on-disk copy under a discovery root", () => {
    const staleDir = join(discoveryRoot, "team-orchestration");
    writePlugin(staleDir, "team-orchestration", "27b2a77");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [] } } }));

    run();

    expect(existsSync(staleDir)).toBe(false);
    // Moved to .legacy, never deleted -- a misdiagnosis stays recoverable.
    expect(existsSync(`${staleDir}.legacy`)).toBe(true);
    expect(existsSync(join(`${staleDir}.legacy`, "openclaw.plugin.json"))).toBe(true);
  });

  it("never touches a symlink in a discovery root (e.g. a link to the canonical copy)", () => {
    const link = join(discoveryRoot, "team-orchestration");
    mkdirSync(discoveryRoot, { recursive: true });
    symlinkSync(join(imageRoot, "team-orchestration"), link, "dir");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [] } } }));

    run();

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(`${link}.legacy`)).toBe(false);
  });

  it("leaves a discovery-root dir that is not actually the bundled plugin", () => {
    const notPlugin = join(discoveryRoot, "team-orchestration");
    mkdirSync(notPlugin, { recursive: true });
    writeFileSync(join(notPlugin, "README.md"), "unrelated dir, no manifest");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [] } } }));

    run();

    expect(existsSync(notPlugin)).toBe(true);
    expect(existsSync(`${notPlugin}.legacy`)).toBe(false);
  });

  it("ignores ids the image does not actually ship", () => {
    // email/easy-models roots have no manifest, so an email shadow is NOT bundled
    // here and must be left alone.
    const emailShadow = join(root, "stale", "email");
    writePlugin(emailShadow, "email", "old");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [emailShadow] } } }));

    run();

    expect(readConfig().plugins.load.paths).toContain(emailShadow);
  });

  it("is idempotent", () => {
    const stale = join(root, "stale", "team-orchestration");
    writePlugin(stale, "team-orchestration", "27b2a77");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [stale] } } }));

    run();
    const first = readFileSync(configFile, "utf-8");
    run();
    const second = readFileSync(configFile, "utf-8");

    expect(second).toBe(first);
  });
});
