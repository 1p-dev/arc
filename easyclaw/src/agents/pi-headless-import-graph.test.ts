import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const tsdownModuleUrl = pathToFileURL(require.resolve("tsdown")).href;
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const stockCodingAgentEntry = normalizeModuleId(
  fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
);
const runtimeTraceMarker = "PI_HEADLESS_RUNTIME_TRACE=";

const productionEntries = {
  catalogue: "src/agents/pi-model-discovery-runtime.ts",
  session: "src/agents/pi-embedded-runner/run/attempt.ts",
} as const;

const requiredModules = [
  "/src/agents/pi-model-discovery-runtime.ts",
  "/src/agents/pi-model-discovery.ts",
  "/src/agents/pi-agent-session.runtime.ts",
  "/src/agents/pi-api-registry.ts",
  "/src/agents/pi-embedded-runner/engram-resource-loader.ts",
  "/src/agents/pi-embedded-runner/run/attempt.ts",
  "/@earendil-works/pi-ai/dist/api/openai-responses.lazy.js",
  "/@earendil-works/pi-ai/dist/models.js",
  "/@earendil-works/pi-coding-agent/dist/core/model-registry.js",
  "/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
  "/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
  "/@earendil-works/pi-coding-agent/dist/core/tools/headless.js",
] as const;

const fixedNativeProviderModules = [
  "/@earendil-works/pi-ai/dist/providers/anthropic.js",
  "/@earendil-works/pi-ai/dist/providers/openai.js",
  "/@earendil-works/pi-ai/dist/providers/openai-codex.js",
  "/@earendil-works/pi-ai/dist/providers/xai.js",
  "/@earendil-works/pi-ai/dist/providers/google.js",
] as const;

const forbiddenModules = [
  ["coding-agent root entry", "/@earendil-works/pi-coding-agent/dist/index.js"],
  ["pi-ai compatibility entry", "/@earendil-works/pi-ai/dist/compat.js"],
  ["pi-ai aggregate OAuth entry", "/@earendil-works/pi-ai/dist/oauth.js"],
  ["Pi builtin provider catalogue", "/@earendil-works/pi-ai/dist/providers/all.js"],
  ["coding-agent run modes", "/@earendil-works/pi-coding-agent/dist/modes/"],
  ["coding-agent CLI", "/@earendil-works/pi-coding-agent/dist/cli"],
  [
    "coding-agent package-manager CLI",
    "/@earendil-works/pi-coding-agent/dist/package-manager-cli.js",
  ],
  ["coding-agent main entry", "/@earendil-works/pi-coding-agent/dist/main.js"],
  ["Pi terminal UI", "/@earendil-works/pi-tui/"],
] as const;

function normalizeModuleId(id: string): string {
  return id.split(path.sep).join("/");
}

function findForbiddenModules(moduleIds: string[]): string[] {
  return forbiddenModules.flatMap(([label, forbiddenModule]) => {
    const matches = moduleIds.filter((id) => id.includes(forbiddenModule));
    if (matches.length === 0) {
      return [];
    }
    return [
      `${label}: ${matches.length} (${matches
        .slice(0, 3)
        .map((id) => {
          if (id.startsWith("file:")) {
            return id;
          }
          return path.relative(packageRoot, id).split(path.sep).join("/");
        })
        .join(", ")})`,
    ];
  });
}

type ImportGraphs = {
  productionModules: string[];
  stockRootModules: string[];
};

async function traceProductionImportGraph(): Promise<ImportGraphs> {
  const staticImports = new Map<string, string[]>();
  const { build } = await import(tsdownModuleUrl);

  await build({
    clean: false,
    config: false,
    cwd: packageRoot,
    deps: {
      alwaysBundle: (id: string) => id.startsWith("@earendil-works/pi-"),
    },
    dts: false,
    entry: { ...productionEntries, stock: stockCodingAgentEntry },
    env: { NODE_ENV: "production" },
    fixedExtension: false,
    logLevel: "error",
    platform: "node",
    plugins: [
      {
        name: "externalize-non-pi-packages",
        resolveId(
          id: string,
          importer: string | undefined,
          options: { isEntry?: boolean } | undefined,
        ) {
          if (
            options?.isEntry ||
            !importer ||
            id.startsWith(".") ||
            path.isAbsolute(id) ||
            id.startsWith("@earendil-works/pi-")
          ) {
            return null;
          }
          return { id, external: true };
        },
      },
      {
        name: "capture-static-import-edges",
        moduleParsed(moduleInfo: {
          id: string;
          importedIds: string[];
          dynamicallyImportedIds: string[];
        }) {
          // Rolldown reports literal dynamic imports separately. Keep them in
          // the bundle, but do not treat an unexecuted stock fallback as boot.
          staticImports.set(
            normalizeModuleId(moduleInfo.id),
            moduleInfo.importedIds.map(normalizeModuleId),
          );
        },
      },
    ],
    write: false,
  });

  const traceStaticClosure = (roots: string[]): string[] => {
    const closure = new Set<string>();
    const pending = [...roots];
    while (pending.length > 0) {
      const id = pending.pop();
      if (!id || closure.has(id)) {
        continue;
      }
      closure.add(id);
      for (const importedId of staticImports.get(id) ?? []) {
        if (staticImports.has(importedId)) {
          pending.push(importedId);
        }
      }
    }
    return [...closure].sort();
  };

  return {
    productionModules: traceStaticClosure(
      Object.values(productionEntries).map((entry) =>
        normalizeModuleId(path.resolve(packageRoot, entry)),
      ),
    ),
    stockRootModules: traceStaticClosure([stockCodingAgentEntry]),
  };
}

type RuntimeTrace = {
  allResolutionEdges: Array<{ parentUrl?: string; url: string }>;
  assistantText: string;
  catalogueModules: string[];
  modelCount: number;
  sessionModules: string[];
};

const runtimeTraceScript = String.raw`
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

const resolvedModules = [];
const allResolutionEdges = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (
      result.url.includes("/@earendil-works/pi-") ||
      result.url.includes("/src/agents/pi-")
    ) {
      resolvedModules.push(result.url);
      allResolutionEdges.push({ url: result.url, parentUrl: context.parentURL });
    }
    return result;
  },
});

process.env.EASY_TEST_HARNESS_PROVIDER = "1";
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";
process.env.OPENCLAW_AUTH_STORE_READONLY = "1";

const harnessPort = await new Promise((resolve, reject) => {
  const reservation = net.createServer();
  reservation.once("error", reject);
  reservation.listen(0, "127.0.0.1", () => {
    const address = reservation.address();
    if (!address || typeof address === "string") {
      reservation.close();
      reject(new Error("Could not reserve a deterministic test-harness port."));
      return;
    }
    reservation.close((error) => (error ? reject(error) : resolve(address.port)));
  });
});
process.env.EASY_TEST_HARNESS_PROVIDER_PORT = String(harnessPort);

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-headless-state-"));
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-headless-agent-"));
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-headless-workspace-"));
process.env.OPENCLAW_STATE_DIR = stateDir;

let stopTestHarnessServer;
let closeProvidersStore;
try {
  const catalogueStart = resolvedModules.length;
  const { AuthProfilesCredentialStore, discoverModels } =
    await import("./src/agents/pi-model-discovery-runtime.ts");
  ({ stopTestHarnessServer } = await import("./src/agents/test-harness/registry.ts"));
  ({ closeProvidersStore } = await import("./src/agents/providers/store.ts"));

  const registry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
  const model = registry.find("easy-test-harness", "responses-16k");
  if (!model) {
    throw new Error("The production catalogue did not register the deterministic test model.");
  }
  const catalogueEnd = resolvedModules.length;

  const { createHeadlessAgentSession } = await import("./src/agents/pi-agent-session.runtime.ts");
  const { SessionManager } =
    await import("@earendil-works/pi-coding-agent/core/session-manager");
  const { SettingsManager } =
    await import("@earendil-works/pi-coding-agent/core/settings-manager");
  const { session } = await createHeadlessAgentSession({
    agentDir,
    cwd: workspaceDir,
    model,
    modelRuntime: registry.modelRuntime,
    sessionManager: SessionManager.inMemory(workspaceDir),
    settingsManager: SettingsManager.inMemory(),
    tools: [],
  });
  try {
    await session.prompt("hello");
    const lastMessage = session.messages.at(-1);
    const assistantText = Array.isArray(lastMessage?.content)
      ? lastMessage.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
      : "";
    const unique = (values) => [...new Set(values)];
    console.log(
      ${JSON.stringify(runtimeTraceMarker)} +
        JSON.stringify({
          allResolutionEdges,
          assistantText,
          catalogueModules: unique(resolvedModules.slice(catalogueStart, catalogueEnd)),
          modelCount: registry.getAll().length,
          sessionModules: unique(resolvedModules.slice(catalogueEnd)),
        }),
    );
  } finally {
    session.dispose();
  }
} finally {
  await stopTestHarnessServer?.();
  closeProvidersStore?.();
  fs.rmSync(agentDir, { force: true, recursive: true });
  fs.rmSync(workspaceDir, { force: true, recursive: true });
  fs.rmSync(stateDir, { force: true, recursive: true });
}
`;

async function traceFreshProcessRuntime(): Promise<RuntimeTrace> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", runtimeTraceScript],
    {
      cwd: packageRoot,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    },
  );
  const markerOffset = stdout.lastIndexOf(runtimeTraceMarker);
  if (markerOffset < 0) {
    throw new Error(`Fresh-process trace did not emit its result marker. Output: ${stdout}`);
  }
  const payload = stdout
    .slice(markerOffset + runtimeTraceMarker.length)
    .split(/\r?\n/u, 1)[0]
    ?.trim();
  if (!payload) {
    throw new Error("Fresh-process trace emitted an empty result.");
  }
  return JSON.parse(payload) as RuntimeTrace;
}

describe("headless Pi production import graph", () => {
  let loadedModules: string[];
  let stockRootModules: string[];

  beforeAll(async () => {
    const graphs = await traceProductionImportGraph();
    loadedModules = graphs.productionModules;
    stockRootModules = graphs.stockRootModules;
  }, 120_000);

  it("traces the real catalogue and session entries through Pi core", () => {
    const missing = requiredModules.filter(
      (requiredModule) => !loadedModules.some((id) => id.endsWith(requiredModule)),
    );

    expect(
      missing,
      "The graph check must follow the production entries and bundle Pi itself, or an externalisation change could make the exclusion test pass without testing the runtime.",
    ).toEqual([]);
  });

  it("keeps interactive, CLI and global provider registration modules out of the static graph", () => {
    const violations = findForbiddenModules(loadedModules);

    expect(
      violations,
      "Gateway boot must stay on Pi's headless static graph. Literal dynamic stock fallbacks are allowed until they are evaluated.",
    ).toEqual([]);
  });

  it("keeps the pi-coding-agent barrel out of every source file", () => {
    // The barrel evaluates ~900ms/+104MB of graph per fresh process (Stage 3,
    // 2026-08-17), and runtime seams outside the traced closures still execute
    // at boot, so the closure checks above cannot catch a reintroduced barrel
    // import on their own. Every needed symbol has a deep ./core/* home; ban
    // the bare specifier outright, in tests too, so the closure stays honest.
    const barrelSpecifierPattern =
      /(?:from\s*|import\s*\(\s*)["']@earendil-works\/pi-coding-agent["']/;
    const sourceRoot = path.join(packageRoot, "src");
    const offenders: string[] = [];
    const stack = [sourceRoot];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.name.endsWith(".ts") && barrelSpecifierPattern.test(readFileSync(fullPath, "utf8"))) {
          offenders.push(path.relative(packageRoot, fullPath));
        }
      }
    }

    expect(
      offenders,
      "Import the needed symbol from its deep @earendil-works/pi-coding-agent/core/* subpath instead of the barrel.",
    ).toEqual([]);
  });

  it("keeps the stock root import as a full CLI and TUI compatibility surface", () => {
    const stockSurface = [
      "/@earendil-works/pi-coding-agent/dist/index.js",
      "/@earendil-works/pi-coding-agent/dist/main.js",
      "/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
      "/@earendil-works/pi-tui/dist/index.js",
    ];
    const missing = stockSurface.filter(
      (requiredModule) => !stockRootModules.some((id) => id.endsWith(requiredModule)),
    );

    expect(
      missing,
      "The negative control must retain Pi's stock compatibility surface, or the headless exclusion could pass because the package itself was stripped.",
    ).toEqual([]);
  });

  it("disables Pi theme discovery for extension-backed resource loaders", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "easy-no-themes-"));
    try {
      const [{ SettingsManager }, { createEmbeddedResourceLoader }] = await Promise.all([
        import("@earendil-works/pi-coding-agent/core/settings-manager"),
        import("./pi-embedded-runner/engram-resource-loader.js"),
      ]);
      const loader = await createEmbeddedResourceLoader({
        agentId: "main",
        cwd: root,
        agentDir: root,
        settingsManager: SettingsManager.inMemory(),
        extensionFactories: [(() => {}) as never],
        systemPrompt: "ordinary",
      });

      expect((loader as unknown as { noThemes: boolean }).noThemes).toBe(true);
      expect(loader?.getThemes()).toEqual({ themes: [], diagnostics: [] });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("does not evaluate stock Pi fallbacks during catalogue creation or a real session turn", async () => {
    const trace = await traceFreshProcessRuntime();

    expect(trace.modelCount).toBeGreaterThan(0);
    expect(trace.assistantText).toBe("hello");
    expect(
      trace.catalogueModules.some((id) =>
        id.endsWith("/@earendil-works/pi-coding-agent/dist/core/model-runtime.js"),
      ),
    ).toBe(true);
    const missingNativeProviders = fixedNativeProviderModules.filter(
      (requiredModule) => !trace.catalogueModules.some((id) => id.endsWith(requiredModule)),
    );
    expect(
      missingNativeProviders,
      "The catalogue trace must evaluate the five intended exact providers without falling back to providers/all.",
    ).toEqual([]);
    expect(
      trace.sessionModules.some((id) => id.endsWith("/src/agents/pi-agent-session.runtime.ts")),
    ).toBe(true);
    expect(
      trace.sessionModules.some((id) =>
        id.endsWith("/@earendil-works/pi-coding-agent/dist/core/sdk.js"),
      ),
    ).toBe(true);
    expect(
      trace.sessionModules.some((id) =>
        id.endsWith("/@earendil-works/pi-coding-agent/dist/core/agent-session.js"),
      ),
    ).toBe(true);

    const violations = findForbiddenModules([...trace.catalogueModules, ...trace.sessionModules]);
    const forbiddenResolutionEdges = trace.allResolutionEdges.filter((edge) =>
      forbiddenModules.some(([, forbiddenModule]) => edge.url.includes(forbiddenModule)),
    );
    expect(
      violations,
      `The fresh process resolves modules only when Node evaluates them. Stock fallbacks may exist as literal dynamic imports, but catalogue creation and the first Easy session turn must not execute them. Forbidden resolution edges: ${JSON.stringify(forbiddenResolutionEdges)}`,
    ).toEqual([]);
  }, 120_000);
});
