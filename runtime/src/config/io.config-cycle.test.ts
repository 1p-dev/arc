import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";

vi.mock("./config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config.js")>();
  return {
    ...actual,
    loadConfig: () => actual.loadConfig(),
  };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, "..", "..");

async function shortestChain(fromEntry: string, toTarget: string): Promise<string[] | null> {
  const result = await build({
    entryPoints: [resolve(RUNTIME_ROOT, fromEntry)],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    metafile: true,
    write: false,
    logLevel: "silent",
    absWorkingDir: RUNTIME_ROOT,
  });

  const inputs = result.metafile.inputs;
  const start = Object.keys(inputs).find((key) => key === fromEntry || key.endsWith(`/${fromEntry}`));
  const target = Object.keys(inputs).find((key) => key === toTarget || key.endsWith(`/${toTarget}`));
  if (!start || !target) {
    return null;
  }

  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) {
      continue;
    }
    for (const imp of inputs[cur]?.imports ?? []) {
      if (imp.kind === "dynamic-import" || !inputs[imp.path] || parent.has(imp.path)) {
        continue;
      }
      parent.set(imp.path, cur);
      if (imp.path === target) {
        const chain: string[] = [];
        let node: string | null = target;
        while (node) {
          chain.push(node);
          node = parent.get(node) ?? null;
        }
        return chain.toReversed();
      }
      queue.push(imp.path);
    }
  }
  return null;
}

describe("config/io and config/config cycle guard", () => {
  it("keeps config/io re-exports defined when config.js uses importOriginal after io.js", async () => {
    const io = await import("./io.js");
    const config = await import("./config.js");
    expect(typeof io.readConfigFileSnapshotForWrite).toBe("function");
    expect(typeof config.isConfigWriteConflictError).toBe("function");
    expect(typeof config.withConfigWriteLease).toBe("function");
    expect(typeof config.writeConfigFile).toBe("function");
    expect(typeof config.readConfigFileSnapshotForWrite).toBe("function");
  });

  it.each(["src/config/config.ts", "src/config/mutate.ts"])(
    "does not import %s transitively from config/io.ts",
    async (target) => {
      const chain = await shortestChain("src/config/io.ts", target);
      expect(chain, `circular import back to ${target}: ${chain?.join(" -> ")}`).toBeNull();
    },
  );
});
