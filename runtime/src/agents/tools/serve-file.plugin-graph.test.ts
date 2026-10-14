/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime `serve-file.ts` is
 * evaluated a SECOND time in a registry of its own.
 *
 * That is the production shape, and here it is load-bearing rather than
 * theoretical. The backup export mints a download token through
 * `serveFilePath`, and it does so in the PLUGIN's graph even though the backup
 * layer is runtime code: the plugin registers the backup RPCs through
 * `player-one/plugin-sdk/player-one-backup`, so `serve-file.ts` is reached along that
 * aliased path. Chunk 23's `/__files__` route serves the token from the other
 * side. If the two graphs held separate token stores,
 * every backup download would 404 with nothing in the logs to say why, and the
 * same split would break the WhatsApp login QR that chunk 16 mints and revokes.
 *
 * The store is anchored on globalThis rather than in module scope, which is the
 * right answer and the reason nothing here moves to a `resolveGlobalSingleton`
 * slot. But "it uses globalThis" is a claim about the code, not evidence about
 * the graphs. This is the evidence.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { getServedFile, listServedFiles, removeServedFile, serveFilePath } from "./serve-file.js";

// The seam died with boot/init.ts (chunk 23); the process-global concern
// outlives the seam route, so the proof loads the module by path in the
// loader's jiti -- the shape any future seam-riding copy would take.
type PluginSdkHosting = typeof import("./serve-file.js");

let pluginGraph: PluginSdkHosting;
let root: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-file-two-graphs-"));
  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of the module in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "serve-file.ts"),
  )) as PluginSdkHosting;
});

afterEach(() => {
  for (const entry of listServedFiles()) {
    removeServedFile(entry.token);
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function tempFile(name: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, name);
  return file;
}

describe("the serve_file token store across the plugin loader's second graph", () => {
  it("really is a second copy, not the same module twice", () => {
    // If this ever becomes false the rest of the file proves nothing.
    expect(pluginGraph.serveFilePath).not.toBe(serveFilePath);
  });

  it("serves, in core, a token the plugin graph minted -- the backup download path", () => {
    // Unique data per case: the store is process-global (LANE-KIT).
    const entry = pluginGraph.serveFilePath(tempFile("backup-a.zip"), { ttlMinutes: 30 });
    const seen = getServedFile(entry.token);
    expect(seen?.filePath).toBe(entry.filePath);
    expect(seen?.filename).toBe("backup-a.zip");
  });

  it("serves, in the plugin graph, a token core minted", () => {
    const entry = serveFilePath(tempFile("qr-b.png"), { ttlMinutes: 5 });
    // Reached through the seam, which is how chunk 16 and 21 see it.
    expect(pluginGraph.serveFilePath).toBeTypeOf("function");
    const listed = listServedFiles().map((e) => e.token);
    expect(listed).toContain(entry.token);
  });

  it("honours a revoke made in the other graph -- the WhatsApp QR case", () => {
    // chunk 16 mints the QR and removes it the moment pairing completes; a
    // split store would leave the code servable after the revoke.
    const entry = pluginGraph.serveFilePath(tempFile("qr-c.png"), { ttlMinutes: 5 });
    expect(getServedFile(entry.token)).toBeTruthy();
    expect(pluginGraph.removeServedFile(entry.token)).toBe(true);
    expect(getServedFile(entry.token)).toBeUndefined();
  });

  it("keeps one store, so a listing from either side sees both graphs' tokens", () => {
    const fromCore = serveFilePath(tempFile("core-d.txt"));
    const fromPlugin = pluginGraph.serveFilePath(tempFile("plugin-d.txt"));
    const tokens = listServedFiles().map((e) => e.token);
    expect(tokens).toContain(fromCore.token);
    expect(tokens).toContain(fromPlugin.token);
  });
});
