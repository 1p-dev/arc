/**
 * One `register()` per plugin per process (operator ruling, 2026-08-30).
 *
 * Before this, the loader's cache key carried the caller's plugin-id scope and
 * the three runtime binding flags, so the gateway's boot pass, the
 * model-catalogue snapshot after the first catalogue build, the web-search
 * snapshot and the last full wiring before listening each ran every plugin's
 * `register()` again: four passes per boot on mai, four `inbound_claim` hooks,
 * and a process-wide slot that threw on the second pass took the gateway down
 * (deploy 63). The four caller shapes below are those four, in one process.
 *
 * What is pinned: one `register()` call across the four; the registration
 * ENTRIES the views hand out are the same objects (the tool factory, the typed
 * hook handler, the route, the gateway method handler), so a hook runner, a
 * tool list, a route table or a method table built from any view is the one
 * built from the registration; a scoped view holds only the plugins it asked
 * for; a caller owning a core handler of the same name has the plugin's copy
 * refused by name, as at registration; and a genuinely different set of
 * discovery inputs (another workspace) is a second registration, which is the
 * control that the counter counts.
 *
 * THE NAMED EXTRA REGISTRATIONS (verify-67 D1, 2026-08-30). A boot may run
 * more than one full register() and still be by design; each has a pin here:
 *   1. an activating caller after a snapshot-first build whose globals were
 *      suppressed (the rebuild that installs them);
 *   2. an activating caller with `cache: false` (fresh discovery after a
 *      runtime install);
 *   3. the deferred-configured-channel full load: the gateway's boot pass
 *      loads with `preferSetupRuntimeForChannelPlugins: true` so configured
 *      channel plugins register setup-runtime and listen comes up fast, and
 *      the reload before sidecars (`server.impl.ts`, "the last full wiring")
 *      passes the flag as false. The flag decides each candidate's
 *      registrationMode, mode is baked into a generation's shared records, so
 *      the two loads are two generations BY KEY and the reload is a full
 *      register() -- the third `[plugin] build:` on a boot with configured
 *      channels, landing wherever the concurrent bootTime steps happen to be
 *      (on mai, inside the sandbox-cli step; adjacency, not causation --
 *      `agent create --no-register` leaves openclaw.json alone by design).
 *      Collapsing it to an in-place mode upgrade of just the channel
 *      candidates is possible but is registry surgery on shared records;
 *      recorded, not done, while the plugin path is being retired.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getGlobalHookRunner, resetGlobalHookRunner } from "./hook-runner-global.js";
import { clearPluginLoaderCache, loadOpenClawPlugins } from "./loader.js";
import { startPluginServices } from "./services.js";
import { clearPluginCommands } from "./command-registration.js";
import { getActivePluginRegistry, resetPluginRuntimeStateForTest } from "./runtime.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };

let root: string;
const previousBundledDir = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;

function writeCountingPlugin(dir: string, id: string): { file: string; counter: string } {
  fs.mkdirSync(dir, { recursive: true });
  const counter = path.join(dir, "register-count.txt");
  const file = path.join(dir, `${id}.cjs`);
  fs.writeFileSync(
    file,
    `const fs = require("node:fs");
module.exports = {
  id: ${JSON.stringify(id)},
  register(api) {
    fs.appendFileSync(${JSON.stringify(counter)}, "x", "utf-8");
    api.registerTool(() => ({
      name: ${JSON.stringify(`${id}_tool`)},
      description: "counts",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    }));
    api.on("before_tool_call", () => undefined);
    api.registerHttpRoute({ path: ${JSON.stringify(`/__${id}__`)}, handler: async () => true, auth: "plugin" });
    api.registerGatewayMethod(${JSON.stringify(`${id}.ping`)}, ({ respond }) => respond(true, { ok: true }));
    api.registerGatewayMethod("health", ({ respond }) => respond(true, { shadow: true }));
    api.registerCommand({
      name: ${JSON.stringify(`${id}-command`)},
      description: "counted command",
      handler: async () => ({ text: "counted" }),
    });
  },
};`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  return { file, counter };
}

function registers(counter: string): number {
  return fs.existsSync(counter) ? fs.readFileSync(counter, "utf-8").length : 0;
}

/**
 * A plugin whose register() records a background service, counting both the
 * registration and every service start -- the shape of the orchestration
 * service in `plugin/index.ts` (moved there from `boot/init.ts` when the boot
 * sequence became gateway boot, chunk 23).
 */
function writeServicePlugin(
  dir: string,
  id: string,
): { file: string; counter: string; startCounter: string } {
  fs.mkdirSync(dir, { recursive: true });
  const counter = path.join(dir, "register-count.txt");
  const startCounter = path.join(dir, "service-start-count.txt");
  const file = path.join(dir, `${id}.cjs`);
  fs.writeFileSync(
    file,
    `const fs = require("node:fs");
module.exports = {
  id: ${JSON.stringify(id)},
  register(api) {
    fs.appendFileSync(${JSON.stringify(counter)}, "x", "utf-8");
    api.registerService({
      id: ${JSON.stringify(`${id}-service`)},
      start: () => {
        fs.appendFileSync(${JSON.stringify(startCounter)}, "x", "utf-8");
      },
    });
  },
};`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  return { file, counter, startCounter };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "loader-register-once-"));
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  clearPluginLoaderCache();
  clearPluginCommands();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});

afterEach(() => {
  clearPluginLoaderCache();
  clearPluginCommands();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  if (previousBundledDir === undefined) delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  else process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = previousBundledDir;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the plugin loader registers each plugin once per process", () => {
  it("serves the four boot-time caller shapes from one register() call, with the same entries", () => {
    const { file, counter } = writeCountingPlugin(path.join(root, "counted"), "counted");
    const config = { plugins: { load: { paths: [file] }, allow: ["counted"] } };
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const coreGatewayHandlers = { health: () => undefined };

    // 1. The gateway's boot pass: scoped to the startup ids, gateway-bindable,
    //    owning the core handlers, activating.
    const boot = loadOpenClawPlugins({
      config,
      workspaceDir,
      onlyPluginIds: ["counted"],
      coreGatewayHandlers,
      runtimeOptions: {
        allowGatewaySubagentBinding: true,
        allowGatewaySessionInputBinding: true,
        allowGatewayConnectionsBinding: true,
      },
    });
    expect(registers(counter)).toBe(1);
    expect(getActivePluginRegistry()).toBe(boot);
    const hookRunner = getGlobalHookRunner();
    expect(hookRunner?.hasHooks("before_tool_call")).toBe(true);

    // 2. The model-catalogue snapshot after the first catalogue build:
    //    non-activating, uncached, snapshot-cached.
    const catalogue = loadOpenClawPlugins({
      config,
      workspaceDir,
      cache: false,
      activate: false,
      cacheProviderSnapshot: true,
    });
    // 3. The web-search snapshot: non-activating, no snapshot cache.
    const webSearch = loadOpenClawPlugins({ config, workspaceDir, cache: false, activate: false });
    // 4. The last full wiring: activating, cached, a different binding flag set,
    //    no scope.
    const wiring = loadOpenClawPlugins({
      config,
      workspaceDir,
      cache: true,
      runtimeOptions: { allowGatewaySubagentBinding: true },
    });

    // 5. The per-turn shape (verify-65): a snapshot for an agent whose
    //    workspace holds no plugins of its own. The generation is keyed on the
    //    discovered SET, so another workspace string is not another
    //    registration -- this is what holds the live `[plugin] build:` count
    //    at one across turns.
    const turnWorkspace = path.join(root, "turn-workspace");
    fs.mkdirSync(turnWorkspace, { recursive: true });
    const turn = loadOpenClawPlugins({
      config,
      workspaceDir: turnWorkspace,
      cache: false,
      activate: false,
    });
    expect(registers(counter)).toBe(1);

    for (const view of [boot, catalogue, webSearch, wiring, turn]) {
      expect(view.plugins.map((entry) => entry.id)).toEqual(["counted"]);
      expect(view.plugins[0]?.status).toBe("loaded");
      // The same registration entries, not copies of them.
      expect(view.tools[0]?.factory).toBe(boot.tools[0]?.factory);
      expect(view.typedHooks[0]?.handler).toBe(boot.typedHooks[0]?.handler);
      expect(view.httpRoutes[0]).toBe(boot.httpRoutes[0]);
      expect(view.gatewayHandlers["counted.ping"]).toBe(boot.gatewayHandlers["counted.ping"]);
      expect(view.gatewayHandlers.health).toBeUndefined();
      expect(view.commands[0]).toBe(boot.commands[0]);
    }
    // The hook runner installed by the activating pass is unchanged by the
    // later passes: same registry behind it, same hooks.
    expect(getGlobalHookRunner()?.hasHooks("before_tool_call")).toBe(true);
    expect(getActivePluginRegistry()).toBe(wiring);
  });

  it("refuses a plugin method that shadows a core handler only for the caller that owns the core table", () => {
    const { file } = writeCountingPlugin(path.join(root, "shadow"), "shadow");
    const config = { plugins: { load: { paths: [file] }, allow: ["shadow"] } };

    const plain = loadOpenClawPlugins({ config, cache: false, activate: false });
    expect(Object.keys(plain.gatewayHandlers).toSorted()).toEqual(["health", "shadow.ping"]);

    const gateway = loadOpenClawPlugins({
      config,
      cache: false,
      activate: false,
      coreGatewayHandlers: { health: () => undefined },
    });
    expect(Object.keys(gateway.gatewayHandlers)).toEqual(["shadow.ping"]);
    expect(gateway.diagnostics.map((entry) => entry.message)).toContain(
      "gateway method already registered: health",
    );
  });

  it("scopes a view to the plugins asked for without registering the others again", () => {
    const first = writeCountingPlugin(path.join(root, "one"), "one");
    const second = writeCountingPlugin(path.join(root, "two"), "two");
    const config = {
      plugins: { load: { paths: [first.file, second.file] }, allow: ["one", "two"] },
    };

    const full = loadOpenClawPlugins({ config });
    expect(full.plugins.map((entry) => entry.id).toSorted()).toEqual(["one", "two"]);
    const scoped = loadOpenClawPlugins({ config, onlyPluginIds: ["two"] });
    expect(scoped.plugins.map((entry) => entry.id)).toEqual(["two"]);
    expect(scoped.tools.map((entry) => entry.pluginId)).toEqual(["two"]);
    expect(scoped.typedHooks.map((entry) => entry.pluginId)).toEqual(["two"]);
    expect(scoped.httpRoutes.map((entry) => entry.pluginId)).toEqual(["two"]);
    expect(scoped.commands.map((entry) => entry.pluginId)).toEqual(["two"]);
    // The scoped view carries the second plugin's handlers only, and they are
    // the registration's own objects.
    expect(Object.keys(scoped.gatewayHandlers)).toEqual(["two.ping"]);
    expect(scoped.gatewayHandlers["two.ping"]).toBe(full.gatewayHandlers["two.ping"]);
    // In the full view the first plugin took `health`; the second's copy was
    // refused by name at registration, exactly as one registry always did,
    // and the refusal is a diagnostic of the second plugin, so the scoped
    // view carries it too.
    expect(full.diagnostics.map((entry) => entry.message)).toContain(
      "gateway method already registered: health",
    );
    expect(scoped.gatewayHandlers.health).toBeUndefined();
    expect(scoped.diagnostics.map((entry) => entry.message)).toContain(
      "gateway method already registered: health",
    );
    expect(registers(first.counter)).toBe(1);
    expect(registers(second.counter)).toBe(1);
  });

  it("registers again only for genuinely different discovery inputs (the control for the counter)", () => {
    const { file, counter } = writeCountingPlugin(path.join(root, "control"), "control");
    const config = { plugins: { load: { paths: [file] }, allow: ["control"] } };
    const envA = { ...process.env, OPENCLAW_HOME: path.join(root, "home-a") };
    const envB = { ...process.env, OPENCLAW_HOME: path.join(root, "home-b") };

    loadOpenClawPlugins({ config, env: envA });
    loadOpenClawPlugins({ config, env: envA, onlyPluginIds: ["control"] });
    expect(registers(counter)).toBe(1);
    // Another home is another set of discovery roots: a second registration.
    loadOpenClawPlugins({ config, env: envB });
    expect(registers(counter)).toBe(2);
    // An activating caller asking for fresh discovery is the other legitimate
    // second registration: a plugin installed since the last build.
    loadOpenClawPlugins({ config, env: envB, cache: false });
    expect(registers(counter)).toBe(3);
  });

  it("registers a plugin a scoped caller did not ask for only when a caller asks for it", () => {
    // The utility-process property: a scoped load imports and registers only
    // its own plugins; the rest wait for a caller that names them.
    const wanted = writeCountingPlugin(path.join(root, "wanted"), "wanted");
    const later = writeCountingPlugin(path.join(root, "later"), "later");
    const config = {
      plugins: { load: { paths: [wanted.file, later.file] }, allow: ["wanted", "later"] },
    };
    const scoped = loadOpenClawPlugins({ config, onlyPluginIds: ["wanted"] });
    expect(scoped.plugins.map((entry) => entry.id)).toEqual(["wanted"]);
    expect(registers(wanted.counter)).toBe(1);
    expect(registers(later.counter)).toBe(0);
    const full = loadOpenClawPlugins({ config });
    expect(full.plugins.map((entry) => entry.id).toSorted()).toEqual(["later", "wanted"]);
    expect(registers(wanted.counter)).toBe(1);
    expect(registers(later.counter)).toBe(1);
  });

  it("starts a service registered by an earlier scoped pass exactly once, from the served registry", async () => {
    // The question lane 19 asked of the generation model (2026-08-30):
    // `plugin/index.ts` warns that its orchestration-service
    // registration must not be process-global guarded, because under the OLD
    // loader the first evaluation could belong to a short-lived registry the
    // gateway never starts. Under the generation model a scoped pass and the
    // boot's unscoped pass extend ONE shared registry: the service the scoped
    // pass recorded IS in the registry the boot call serves, register() does
    // not run again for it, and `startPluginServices` over the served view
    // runs it exactly once. A generation nobody starts can only come from a
    // different discovery key, and the boot's own call never returns that one.
    const svc = writeServicePlugin(path.join(root, "svc"), "svc");
    const other = writeCountingPlugin(path.join(root, "other"), "other");
    const config = {
      plugins: { load: { paths: [svc.file, other.file] }, allow: ["svc", "other"] },
    };

    // A scoped call arrives first -- the shape the old warning feared.
    const scoped = loadOpenClawPlugins({ config, onlyPluginIds: ["svc"] });
    expect(registers(svc.counter)).toBe(1);
    expect(scoped.services.filter((entry) => entry.pluginId === "svc")).toHaveLength(1);

    // The boot's own unscoped call: the same generation, extended, not rebuilt.
    const served = loadOpenClawPlugins({ config });
    expect(registers(svc.counter)).toBe(1);
    const servedEntries = served.services.filter((entry) => entry.pluginId === "svc");
    expect(servedEntries).toHaveLength(1);
    // The served registry hands out the entry the scoped pass recorded.
    expect(servedEntries[0]).toBe(scoped.services.find((entry) => entry.pluginId === "svc"));

    // Sidecar start over the served view: the service runs exactly once.
    const handle = await startPluginServices({ registry: served as any, config: {} as any });
    expect(registers(svc.startCounter)).toBe(1);
    await handle.stop();
  });

  it("treats the deferred-channel reload as its own generation: the named third registration", () => {
    // The gateway's boot pass prefers setup-runtime for configured channel
    // plugins (listen first), and the reload before sidecars asks for the full
    // modes. The flag decides each candidate's registrationMode and mode is
    // baked into a generation's shared records, so the reload is a second
    // full register() BY KEY -- for every plugin, channel or not. This is
    // verify-67's D1, attributed: the third `[plugin] build:` on a boot with
    // configured channels comes from this call shape, and it is stable -- a
    // repeat of the reload's own shape registers nothing further.
    const { file, counter } = writeCountingPlugin(path.join(root, "deferred"), "deferred");
    const config = { plugins: { load: { paths: [file] }, allow: ["deferred"] } };

    const bootPass = loadOpenClawPlugins({ config, preferSetupRuntimeForChannelPlugins: true });
    expect(registers(counter)).toBe(1);

    const reload = loadOpenClawPlugins({ config });
    expect(registers(counter)).toBe(2);
    expect(reload).not.toBe(bootPass);
    // The reload's generation is what the gateway serves from here on.
    expect(getActivePluginRegistry()).toBe(reload);

    // Stable: the reload's shape again -- and the boot shape again -- register
    // nothing further; both generations stand.
    loadOpenClawPlugins({ config });
    loadOpenClawPlugins({ config, preferSetupRuntimeForChannelPlugins: true });
    expect(registers(counter)).toBe(2);
  });
});
