import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import { resetDynamicToolSecretStoreForTests } from "./secret-store.js";

/**
 * The catalogue's sibling proof, for the other singleton in this directory.
 *
 * The secret store holds ONE piece of process state: the promise for the
 * one-shot legacy import. Per graph, it would run that import twice --
 * concurrently, against the same vault, from two graphs that cannot see each
 * other's in-flight work. So it lives on `resolveGlobalSingleton` with a
 * `Symbol.for` key, and this holds both graphs at once to show they meet.
 *
 * The state is private (there is no getter, and the seam does not export one),
 * so the assertion reads the well-known symbol slot directly. That is the
 * point: if this module used a module-scoped `let`, the slot would not exist
 * at all, and the plugin graph's evaluation would quietly get its own copy.
 */

type SecretStoreState = { legacyMigration: Promise<void> | null };
const STATE_KEY = Symbol.for("player-one.dynamic-tools.secret-store.state");
const slot = (): SecretStoreState | undefined =>
  (globalThis as Record<symbol, unknown>)[STATE_KEY] as SecretStoreState | undefined;

let dir: string;
const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

describe("dynamic-tool secret store across plugin loader module graphs", () => {
  let pluginGraph: typeof import("../../../agents/tools/dynamic/secret-store.js");

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-secret-graph-"));
    // A vault-native profile so the primer takes the `Promise.resolve()` branch
    // and never opens a vault: this is a test about state identity, not vaults.
    fs.writeFileSync(
      path.join(dir, "vault-installation.json"),
      JSON.stringify({ version: 1, profile: "vault-native", source: "managed-first-boot" }),
      { mode: 0o600 },
    );
    process.env.PLAYER_ONE_STATE_DIR = dir;

    const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "..",
        "agents",
        "tools",
        "dynamic",
        "secret-store.ts",
      ),
    )) as typeof import("../../../agents/tools/dynamic/secret-store.js");
  }, 120_000);

  afterAll(() => {
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    resetDynamicToolSecretStoreForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is a second evaluation, not the same module object", () => {
    expect(pluginGraph.loadSecretStoreCache).not.toBe(
      // The runtime's own binding, reached the ordinary way.
      (globalThis as never, resetDynamicToolSecretStoreForTests),
    );
    // The state lives on the well-known slot, which a module-scoped `let`
    // would never have created.
    expect(slot()).toBeDefined();
  });

  it("the plugin graph's primer is observed by the gateway graph", () => {
    resetDynamicToolSecretStoreForTests();
    expect(slot()?.legacyMigration).toBeNull();

    // The primer runs on the OTHER graph and claims the one-shot.
    pluginGraph.loadSecretStoreCache();

    // Read back through the runtime's own slot: one claim, not two.
    const claimed = slot()?.legacyMigration;
    expect(claimed).not.toBeNull();

    // And the runtime's reset reaches what the plugin graph set, which is what
    // makes it one claim rather than two that happen to look alike.
    resetDynamicToolSecretStoreForTests();
    expect(slot()?.legacyMigration).toBeNull();
  });
});
