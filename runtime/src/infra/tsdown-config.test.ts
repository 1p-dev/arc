import { describe, expect, it } from "vitest";
import tsdownConfig from "../../tsdown.config.ts";

type TsdownConfigEntry = {
  deps?: {
    neverBundle?: unknown;
  };
  entry?: Record<string, string> | string[];
  outDir?: string;
};

function asConfigArray(config: unknown): TsdownConfigEntry[] {
  return Array.isArray(config) ? (config as TsdownConfigEntry[]) : [config as TsdownConfigEntry];
}

function entryKeys(config: TsdownConfigEntry): string[] {
  if (!config.entry || Array.isArray(config.entry)) {
    return [];
  }
  return Object.keys(config.entry);
}

describe("tsdown config", () => {
  it("keeps core, plugin runtime, plugin-sdk, bundled plugins, and bundled hooks in one dist graph", () => {
    const configs = asConfigArray(tsdownConfig);
    const distGraphs = configs.filter((config) => {
      const keys = entryKeys(config);
      return (
        keys.includes("index") ||
        keys.includes("plugins/runtime/index") ||
        keys.includes("plugin-sdk/index") ||
        keys.includes("extensions/openai/index") ||
        keys.includes("bundled/boot-md/handler")
      );
    });

    expect(distGraphs).toHaveLength(1);
    expect(entryKeys(distGraphs[0])).toEqual(
      expect.arrayContaining([
        "index",
        "plugins/runtime/index",
        "plugin-sdk/compat",
        "plugin-sdk/index",
        "extensions/openai/index",
        "extensions/matrix/index",
        "extensions/msteams/index",
        "extensions/feishu/index",
        "extensions/whatsapp/index",
        "bundled/boot-md/handler",
      ]),
    );
  });

  it("does not emit plugin-sdk or hooks from a separate dist graph", () => {
    const configs = asConfigArray(tsdownConfig);

    expect(configs.some((config) => config.outDir === "dist/plugin-sdk")).toBe(false);
    expect(
      configs.some((config) =>
        Array.isArray(config.entry) ? config.entry.some((entry) => entry.includes("src/hooks/")) : false,
      ),
    ).toBe(false);
  });

  it("keeps the Feishu and LanceDB SDKs and the email transports external", () => {
    // The Feishu SDK resolves at runtime from dist/extensions/feishu/node_modules,
    // loaded on first use by extensions/feishu/src/sdk.ts (#833).
    const configs = asConfigArray(tsdownConfig);
    const distGraph = configs.find(
      (config) =>
        !Array.isArray(config.entry) && config.entry?.["extensions/feishu/index"] === "extensions/feishu/index.ts",
    );

    expect(distGraph).toBeDefined();
    // The email trio joined when the email channel became a bundled runtime
    // extension (997097674): imapflow, mailparser and nodemailer carry
    // dynamic requires and iconv data tables that do not survive bundling,
    // so they stay external and resolve at runtime from the staged
    // dist/extensions/email/node_modules -- see tsdown.config.ts.
    // @parcel/watcher ships platform-specific native .node prebuilds resolved
    // at runtime via node-gyp-build, so it also stays external.
    expect(distGraph?.deps?.neverBundle).toEqual([
      "@lancedb/lancedb",
      "@larksuiteoapi/node-sdk",
      "@parcel/watcher",
      "imapflow",
      "mailparser",
      "nodemailer",
    ]);
  });
});
