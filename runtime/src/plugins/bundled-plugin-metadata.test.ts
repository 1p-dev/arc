import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectBundledPluginMetadata,
  writeBundledPluginMetadataModule,
} from "../../scripts/generate-bundled-plugin-metadata.mjs";
import { normalizeChatChannelId } from "../channels/registry.js";
import { BUNDLED_PLUGIN_METADATA, resolveBundledPluginGeneratedPath } from "./bundled-plugin-metadata.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bundled plugin metadata", () => {
  it("matches the generated metadata snapshot", () => {
    expect(BUNDLED_PLUGIN_METADATA).toEqual(collectBundledPluginMetadata({ repoRoot }));
  });

  it("captures setup-entry metadata for bundled channel plugins", () => {
    const discord = BUNDLED_PLUGIN_METADATA.find((entry) => entry.dirName === "discord");
    expect(discord?.source).toEqual({ source: "./index.ts", built: "index.js" });
    expect(discord?.setupSource).toEqual({ source: "./setup-entry.ts", built: "setup-entry.js" });
    expect(discord?.manifest.id).toBe("discord");
  });

  it("registers every bundled channel outside the built-in catalogue before it is configured", () => {
    // A bundled channel whose id is not a built-in chat channel has no static
    // setup catalogue entry, so the Messaging page can only list it while the
    // plugin is registered. Without the startup opt-in the gateway keeps it
    // lazy until an account exists, and the only place to create that account
    // is the card that never appears: nostr on server1, 2026-09-04, enabled and
    // allow-listed, loaded by nothing and absent from Messaging with no log
    // line. Email carried the flag alone; every sibling gets it here.
    const lazyOutsideCatalogue = BUNDLED_PLUGIN_METADATA.filter((entry) => {
      const channelId = entry.packageManifest?.channel?.id;
      if (!channelId || normalizeChatChannelId(channelId)) {
        return false;
      }
      return entry.packageManifest?.startup?.registerChannelBeforeConfigured !== true;
    }).map((entry) => entry.dirName);
    expect(lazyOutsideCatalogue).toEqual([]);
  });

  it("prefers built generated paths when present and falls back to source paths", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-bundled-plugin-metadata-"));
    tempDirs.push(tempRoot);

    fs.mkdirSync(path.join(tempRoot, "plugin"), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, "plugin", "index.ts"), "export {};\n", "utf8");
    expect(
      resolveBundledPluginGeneratedPath(tempRoot, {
        source: "plugin/index.ts",
        built: "plugin/index.js",
      }),
    ).toBe(path.join(tempRoot, "plugin", "index.ts"));

    fs.writeFileSync(path.join(tempRoot, "plugin", "index.js"), "export {};\n", "utf8");
    expect(
      resolveBundledPluginGeneratedPath(tempRoot, {
        source: "plugin/index.ts",
        built: "plugin/index.js",
      }),
    ).toBe(path.join(tempRoot, "plugin", "index.js"));
  });

  it("supports check mode for stale generated artifacts", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-bundled-plugin-generated-"));
    tempDirs.push(tempRoot);

    writeJson(path.join(tempRoot, "extensions", "alpha", "package.json"), {
      name: "@1p-dev/alpha",
      version: "0.0.1",
      "player-one": {
        extensions: ["./index.ts"],
      },
    });
    writeJson(path.join(tempRoot, "extensions", "alpha", "1p.plugin.json"), {
      id: "alpha",
      configSchema: { type: "object" },
    });

    const initial = writeBundledPluginMetadataModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-plugin-metadata.generated.ts",
    });
    expect(initial.wrote).toBe(true);

    const current = writeBundledPluginMetadataModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-plugin-metadata.generated.ts",
      check: true,
    });
    expect(current.changed).toBe(false);
    expect(current.wrote).toBe(false);

    fs.writeFileSync(path.join(tempRoot, "src/plugins/bundled-plugin-metadata.generated.ts"), "// stale\n", "utf8");

    const stale = writeBundledPluginMetadataModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-plugin-metadata.generated.ts",
      check: true,
    });
    expect(stale.changed).toBe(true);
    expect(stale.wrote).toBe(false);
  });

  it("keeps an optional add-on's committed entry when its folder is not in the tree", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-bundled-plugin-optional-"));
    tempDirs.push(tempRoot);
    const outputPath = "src/plugins/bundled-plugin-metadata.generated.ts";
    for (const id of ["alpha", "anthropic-subscription"]) {
      writeJson(path.join(tempRoot, "extensions", id, "package.json"), {
        name: `@1p-dev/${id}`,
        version: "0.0.1",
        "player-one": { extensions: ["./index.ts"] },
      });
      writeJson(path.join(tempRoot, "extensions", id, "1p.plugin.json"), {
        id,
        configSchema: { type: "object" },
        providerAuthEnvVars: { [id]: ["SOME_TOKEN"] },
      });
    }
    // A full tree writes both entries.
    writeBundledPluginMetadataModule({ repoRoot: tempRoot, outputPath });
    expect(collectBundledPluginMetadata({ repoRoot: tempRoot }).map((entry) => entry.dirName)).toEqual([
      "alpha",
      "anthropic-subscription",
    ]);

    // The public tree has no add-on folder: its committed entry stays, a check passes, and a rewrite changes nothing.
    fs.rmSync(path.join(tempRoot, "extensions", "anthropic-subscription"), { recursive: true });
    expect(collectBundledPluginMetadata({ repoRoot: tempRoot }).map((entry) => entry.dirName)).toEqual([
      "alpha",
      "anthropic-subscription",
    ]);
    expect(writeBundledPluginMetadataModule({ repoRoot: tempRoot, outputPath, check: true }).changed).toBe(false);

    // Any other plugin whose folder is gone is dropped, as before.
    fs.rmSync(path.join(tempRoot, "extensions", "alpha"), { recursive: true });
    expect(collectBundledPluginMetadata({ repoRoot: tempRoot }).map((entry) => entry.dirName)).toEqual([
      "anthropic-subscription",
    ]);
  });
});
