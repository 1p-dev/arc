import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Structural guard for the core/SDK -> extension boundary.
 *
 * `channel-import-guardrails.test.ts` checks one file's imports at a time, which cannot
 * see a violation three hops away. This bundles a provider plugin entry and walks the
 * real module graph, which is how the cost actually lands: on 2026-08-13 loading
 * extensions/anthropic without activating it reached 8,618 modules and 111 MB, including
 * 232 @node-llama-cpp modules plus Skia canvas and reflink native bindings, because
 * src/config imported extensions/whatsapp and src/plugin-sdk imported extensions/discord.
 * That cost 20.7s outside vitest and 183-202s inside it, per fork, and every file in the
 * base lane paid it through the shared setup.
 *
 * This mirrors the manual recipe in dev-skills/router-coding exactly, so the test and the
 * documented measurement cannot disagree. A failure prints the shortest import chain to
 * the offending module, which names the edge directly.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const ENTRY = "extensions/anthropic/index.ts";

/** Reaching any of these from a provider entry is the defect this test exists to catch. */
const FORBIDDEN: Array<{ label: string; pattern: RegExp }> = [
  { label: "node-llama native runtime", pattern: /node-llama/i },
  { label: "reflink native binding", pattern: /@reflink\// },
  { label: "Skia/canvas rendering", pattern: /canvas-element|@napi-rs\/canvas|\bskia\b/i },
  // Not all of src/memory: sqlite.ts is a shared node:sqlite loader the vault store
  // legitimately uses. The cost is the embeddings/model-loading half.
  {
    label: "memory/embeddings stack",
    pattern: /^src\/memory\/(index|manager|embeddings|node-llama)\.ts$/,
  },
  { label: "agent command surface", pattern: /^src\/commands\/agent\.ts$/ },
  {
    label: "channel extensions",
    pattern: /^extensions\/(whatsapp|discord|slack|telegram|signal|matrix|irc|line|msteams)\//,
  },
];

/**
 * Total bundled module ceiling. Was 8,618 with the boundary violations in place and is
 * 3,613 without them; the remaining weight is third-party SDKs (pi-ai -> @mistralai,
 * @aws-sdk/client-bedrock), not boundary violations. Raise this only with a measurement
 * showing the added modules are genuinely needed.
 */
const MODULE_BUDGET = 4200;

type Graph = { inputs: string[]; chainTo: (target: string) => string };

async function buildGraph(): Promise<Graph> {
  const result = await build({
    entryPoints: [resolve(REPO_ROOT, ENTRY)],
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    // outdir names the copy-loader outputs; write:false means nothing reaches disk.
    write: false,
    outdir: resolve(REPO_ROOT, "node_modules/.cache/plugin-graph-budget"),
    logLevel: "silent",
    absWorkingDir: REPO_ROOT,
    loader: { ".node": "copy" },
    // Optional platform-specific packages that need not resolve for this measurement.
    external: ["@node-llama-cpp/*", "chromium-bidi/*"],
  });

  const inputs = result.metafile.inputs;
  const entryKey =
    Object.keys(inputs).find((name) => name === ENTRY) ??
    Object.keys(inputs).find((name) => name.endsWith(ENTRY));
  if (!entryKey) {
    throw new Error(`entry ${ENTRY} missing from metafile`);
  }

  const edges = new Map<string, string[]>();
  for (const [name, info] of Object.entries(inputs)) {
    edges.set(
      name,
      info.imports.map((entry) => entry.path).filter((path) => inputs[path]),
    );
  }

  const parent = new Map<string, string | null>([[entryKey, null]]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    for (const next of edges.get(current) ?? []) {
      if (parent.has(next)) {
        continue;
      }
      parent.set(next, current);
      queue.push(next);
    }
  }

  return {
    inputs: [...parent.keys()],
    chainTo: (target: string) => {
      const chain: string[] = [];
      let cursor: string | null | undefined = target;
      while (cursor) {
        chain.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      return chain.reverse().join("\n  -> ");
    },
  };
}

describe("provider plugin import graph budget", () => {
  let graph: Graph;

  beforeAll(async () => {
    graph = await buildGraph();
  }, 120_000);

  it("finds the entry's graph", () => {
    expect(graph.inputs.length).toBeGreaterThan(100);
  });

  for (const rule of FORBIDDEN) {
    it(`does not reach the ${rule.label}`, () => {
      const hit = graph.inputs.find((name) => rule.pattern.test(name));
      expect(
        hit ? `${ENTRY} reaches the ${rule.label}:\n  ${graph.chainTo(hit)}` : null,
      ).toBeNull();
    });
  }

  it("stays within the module budget", () => {
    expect(
      graph.inputs.length,
      `${ENTRY} pulls ${graph.inputs.length} modules (budget ${MODULE_BUDGET})`,
    ).toBeLessThanOrEqual(MODULE_BUDGET);
  });
});
