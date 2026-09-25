/**
 * @discordjs/voice loads from the extension's own node_modules even when the
 * build has moved the loader into a chunk at the dist root (#838).
 *
 * The package is only staged into dist/extensions/discord/node_modules. The
 * loader used to require it anchored on its own location, which after the
 * build is dist/, so the first voice join on a built install could not find
 * it. This bundles sdk-runtime.ts into a file at the root of a temporary dist,
 * installs a stand-in package only under dist/extensions/discord/node_modules,
 * and requires the chunk the way the plugin loader does.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleIntoDistChunk, installStandInPackage } from "../../../../test/helpers/extensions/dist-chunk.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const LOADS = "__discordStandInVoiceLoads";

type SdkRuntimeModule = typeof import("./sdk-runtime.js");

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "discord-voice-chunk-"));
  delete (globalThis as Record<string, unknown>)[LOADS];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[LOADS];
});

function bundleSdkRuntime(): Promise<string> {
  return bundleIntoDistChunk({
    entry: path.join(here, "sdk-runtime.ts"),
    distDir: path.join(root, "dist"),
    name: "discord-voice-sdk-runtime",
  });
}

describe("the Discord voice SDK shipped in a dist chunk", () => {
  it("loads nothing until first use, then resolves the extension-local package once", async () => {
    const chunk = await bundleSdkRuntime();
    installStandInPackage(
      path.join(root, "dist", "extensions", "discord", "node_modules"),
      "@discordjs/voice",
      `globalThis.${LOADS} = (globalThis.${LOADS} ?? 0) + 1;\nexports.joinVoiceChannel = function joinVoiceChannel() {};\nexports.standIn = true;\n`,
    );

    const mod = nodeRequire(chunk) as SdkRuntimeModule;
    expect((globalThis as Record<string, unknown>)[LOADS]).toBeUndefined();

    const sdk = mod.loadDiscordVoiceSdk() as unknown as { joinVoiceChannel: unknown; standIn?: boolean };
    expect(sdk.standIn).toBe(true);
    expect(typeof sdk.joinVoiceChannel).toBe("function");
    expect(mod.loadDiscordVoiceSdk()).toBe(sdk);
    expect((globalThis as Record<string, unknown>)[LOADS]).toBe(1);
  });

  it("names the package when it is not installed", async () => {
    const mod = nodeRequire(await bundleSdkRuntime()) as SdkRuntimeModule;

    expect(() => mod.loadDiscordVoiceSdk()).toThrow(/@discordjs\/voice/);
  });
});
