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
    writeFileSync(
      join(dir, "build-info.json"),
      JSON.stringify({ version: "1", commit, builtAt: "2026-05-29" }),
    );
  }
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
  // prove the guard ignores ids not present in the image. The roots mirror
  // docker-setup.mjs: the two path-rooted plugins under /app, and the email
  // channel under the gateway's compiled extensions tree.
  writePlugin(join(imageRoot, "team-orchestration"), "team-orchestration", "aac25d0");
  bundledRoots = [
    join(imageRoot, "team-orchestration"),
    join(imageRoot, "easy-models"),
    join(imageRoot, "dist", "extensions", "email"),
  ];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("pinBundledPlugins", () => {
  it("quarantines (moves, not deletes) a stale on-disk copy under a discovery root", () => {
    const staleDir = join(discoveryRoot, "team-orchestration");
    writePlugin(staleDir, "team-orchestration", "27b2a77");
    const configRaw = JSON.stringify({ plugins: { load: { paths: ["user-owned"] } } });
    writeFileSync(configFile, configRaw);

    run();

    expect(readFileSync(configFile, "utf-8")).toBe(configRaw);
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
    const configRaw = JSON.stringify({ plugins: { load: { paths: [emailShadow] } } });
    writeFileSync(configFile, configRaw);

    run();

    expect(readFileSync(configFile, "utf-8")).toBe(configRaw);
    expect(existsSync(emailShadow)).toBe(true);
  });

  it("quarantines a stale email copy once the image ships the bundled extension", () => {
    // The email channel's image root is dist/extensions/email. A copy left under
    // the discovery root by an older deploy (origin global, which outranks
    // bundled when tracked) is moved aside exactly like a team-orchestration one.
    writePlugin(join(imageRoot, "dist", "extensions", "email"), "email", "r3");
    const staleEmail = join(discoveryRoot, "email");
    writePlugin(staleEmail, "email", "old");
    writeFileSync(configFile, JSON.stringify({ plugins: { load: { paths: [] } } }));

    run();

    expect(existsSync(staleEmail)).toBe(false);
    expect(existsSync(join(`${staleEmail}.legacy`, "openclaw.plugin.json"))).toBe(true);
  });

  it("is idempotent", () => {
    const stale = join(discoveryRoot, "team-orchestration");
    writePlugin(stale, "team-orchestration", "27b2a77");
    const configRaw = JSON.stringify({ plugins: { load: { paths: ["user-owned"] } } });
    writeFileSync(configFile, configRaw);

    run();
    const firstEntries = readFileSync(join(`${stale}.legacy`, "openclaw.plugin.json"), "utf-8");
    run();

    expect(readFileSync(configFile, "utf-8")).toBe(configRaw);
    expect(readFileSync(join(`${stale}.legacy`, "openclaw.plugin.json"), "utf-8")).toBe(
      firstEntries,
    );
    expect(existsSync(`${stale}.legacy.${process.pid}`)).toBe(false);
  });
});
