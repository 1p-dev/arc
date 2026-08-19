import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinBundledPlugins } from "../../plugin/scripts/pin-bundled-plugins.mjs";

let root: string | undefined;

function writePlugin(dir: string, id: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    `${JSON.stringify({ id, version: "0.0.0" })}\n`,
    "utf8",
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("pinBundledPlugins config boundary", () => {
  it("quarantines stale discovery copies without reading or writing live config", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pin-bundled-config-race-"));
    const configFile = path.join(root, "openclaw.json");
    const bundledRoot = path.join(root, "app", "team-orchestration");
    const discoveryRoot = path.join(root, "extensions");
    const staleRoot = path.join(discoveryRoot, "team-orchestration");
    writePlugin(bundledRoot, "team-orchestration");
    writePlugin(staleRoot, "team-orchestration");
    const winnerRaw = `${JSON.stringify(
      {
        env: { vars: { BASE: "kept", EXTERNAL_WINNER: "landed" } },
        logging: { level: "debug" },
        plugins: { load: { paths: [bundledRoot] } },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(configFile, winnerRaw, "utf8");
    const realReadFileSync = fs.readFileSync.bind(fs);
    const realWriteFileSync = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (path.resolve(String(args[0])) === path.resolve(configFile)) {
        throw new Error("pin script must not read live config");
      }
      return Reflect.apply(realReadFileSync, fs, args);
    });
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
      if (path.resolve(String(args[0])) === path.resolve(configFile)) {
        throw new Error("pin script must not write live config");
      }
      return Reflect.apply(realWriteFileSync, fs, args);
    });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });

    await pinBundledPlugins({
      configFile,
      bundledRoots: [bundledRoot],
      discoveryRoots: [discoveryRoot],
    });

    expect(realReadFileSync(configFile, "utf8")).toBe(winnerRaw);
    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.existsSync(`${staleRoot}.legacy`)).toBe(true);
    expect(logs.join("\n")).toMatch(/quarantined stale team-orchestration/iu);
  });
});
