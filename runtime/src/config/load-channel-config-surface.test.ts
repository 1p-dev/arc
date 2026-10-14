import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadChannelConfigSurfaceModule } from "../../scripts/load-channel-config-surface.ts";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const tempDirs: string[] = [];

function makeTempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  return root;
}

/** A module of already-built schemas, so the fixture needs no zod. */
function writeSchemaModule(exports: Record<string, Record<string, unknown>>): {
  repoRoot: string;
  modulePath: string;
} {
  const repoRoot = makeTempRoot("player-one-config-surface-");
  const packageRoot = path.join(repoRoot, "extensions", "demo");
  const modulePath = path.join(packageRoot, "src", "config-schema.js");
  fs.mkdirSync(path.join(packageRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  fs.writeFileSync(
    modulePath,
    Object.entries(exports)
      .map(
        ([name, properties]) => `export const ${name} = { schema: ${JSON.stringify({ type: "object", properties })} };`,
      )
      .join("\n"),
    "utf8",
  );
  return { repoRoot, modulePath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadChannelConfigSurfaceModule", () => {
  it("retries from an isolated package copy when extension-local node_modules is broken", async () => {
    const repoRoot = makeTempRoot("player-one-config-surface-");
    const packageRoot = path.join(repoRoot, "extensions", "demo");
    const modulePath = path.join(packageRoot, "src", "config-schema.js");

    fs.mkdirSync(path.join(packageRoot, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "@player-one/demo", type: "module" }, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      modulePath,
      [
        "import { z } from 'zod';",
        "export const DemoChannelConfigSchema = {",
        "  schema: {",
        "    type: 'object',",
        "    properties: { ok: { type: z.object({}).shape ? 'string' : 'string' } },",
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );

    fs.mkdirSync(path.join(repoRoot, "node_modules", "zod"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, "node_modules", "zod", "package.json"),
      JSON.stringify({
        name: "zod",
        type: "module",
        exports: { ".": "./index.js" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoRoot, "node_modules", "zod", "index.js"),
      "export const z = { object: () => ({ shape: {} }) };\n",
      "utf8",
    );

    const poisonedStorePackage = path.join(repoRoot, "node_modules", ".pnpm", "zod@0.0.0", "node_modules", "zod");
    fs.mkdirSync(poisonedStorePackage, { recursive: true });
    fs.mkdirSync(path.join(packageRoot, "node_modules"), { recursive: true });
    fs.symlinkSync(
      "../../../node_modules/.pnpm/zod@0.0.0/node_modules/zod",
      path.join(packageRoot, "node_modules", "zod"),
      "dir",
    );

    await expect(loadChannelConfigSurfaceModule(modulePath, { repoRoot, channelId: "demo" })).resolves.toMatchObject({
      schema: {
        type: "object",
        properties: {
          ok: { type: "string" },
        },
      },
    });
  });

  // #806: email exports EmailAuthConfigSchema before its raw EmailChannelConfigSchema, and the
  // loader took the first *ConfigSchema it met, so the baseline documented the auth union as
  // the channel and lost every channels.email.accounts.* key.
  it("reads email's channel schema, not the auth schema it exports first", async () => {
    const surface = await loadChannelConfigSurfaceModule(
      path.join(RUNTIME_ROOT, "extensions", "email", "src", "config-schema.ts"),
      { repoRoot: RUNTIME_ROOT, channelId: "email" },
    );

    expect(Object.keys((surface.schema.properties ?? {}) as Record<string, unknown>).toSorted()).toEqual([
      "accounts",
      "defaultAccount",
    ]);
  });

  it("picks the export named for the channel, whatever order the module exports in", async () => {
    const { repoRoot, modulePath } = writeSchemaModule({
      DemoAuthConfigSchema: { mode: { type: "string" } },
      DemoConfigSchema: { accounts: { type: "object" } },
    });

    const surface = await loadChannelConfigSurfaceModule(modulePath, { repoRoot, channelId: "demo" });

    expect(Object.keys(surface.schema.properties as Record<string, unknown>)).toEqual(["accounts"]);
  });

  it("prefers <id>ChannelConfigSchema over <id>ConfigSchema", async () => {
    const { repoRoot, modulePath } = writeSchemaModule({
      DemoConfigSchema: { raw: { type: "string" } },
      DemoChannelConfigSchema: { built: { type: "string" } },
    });

    const surface = await loadChannelConfigSurfaceModule(modulePath, { repoRoot, channelId: "demo" });

    expect(Object.keys(surface.schema.properties as Record<string, unknown>)).toEqual(["built"]);
  });

  it("matches a hyphenated channel id against a PascalCase export", async () => {
    const { repoRoot, modulePath } = writeSchemaModule({
      NextcloudTalkAccountConfigSchema: { account: { type: "string" } },
      NextcloudTalkConfigSchema: { channel: { type: "string" } },
    });

    const surface = await loadChannelConfigSurfaceModule(modulePath, { repoRoot, channelId: "nextcloud-talk" });

    expect(Object.keys(surface.schema.properties as Record<string, unknown>)).toEqual(["channel"]);
  });

  it("refuses a module with no export named for its channel rather than guessing", async () => {
    const { repoRoot, modulePath } = writeSchemaModule({
      OtherConfigSchema: { other: { type: "string" } },
    });

    await expect(loadChannelConfigSurfaceModule(modulePath, { repoRoot, channelId: "demo" })).rejects.toThrow(
      /DemoChannelConfigSchema or DemoConfigSchema.*OtherConfigSchema/,
    );
  });
});
