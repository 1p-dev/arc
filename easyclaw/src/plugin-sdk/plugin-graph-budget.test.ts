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

async function buildGraph(entry: string = ENTRY): Promise<Graph> {
  const result = await build({
    entryPoints: [resolve(REPO_ROOT, entry)],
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
    Object.keys(inputs).find((name) => name === entry) ??
    Object.keys(inputs).find((name) => name.endsWith(entry));
  if (!entryKey) {
    throw new Error(`entry ${entry} missing from metafile`);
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

/**
 * The same guard, pointed at the migration seams.
 *
 * The entry above measures ONE provider plugin, which is why six `easy-*` seams could be
 * added during chunk 01 with this file green throughout: no `src/plugin-sdk/*` entrypoint
 * was ever an entry of it, so a seam reaching a channel extension was invisible. These
 * entries close that. A seam is exactly the shape that goes wrong -- it is imported by
 * plugin code that runs in the gateway process and, in the plugin test lane, by suites
 * whose aliases cover only a handful of subpaths, so an accidental edge into an extension
 * surfaces there as "cannot find package openclaw/plugin-sdk/<something>" in a file the
 * suite has never heard of.
 *
 * Ceilings are the measured size of each graph at the time of writing, with no slack, per
 * the convention on the budget above: raise one only with a measurement showing the added
 * modules are genuinely needed.
 */
const SEAM_BUDGETS: Array<{ subpath: string; modules: number; reachesChannelExtension?: string }> =
  [
    // +1 on EVERY seam, measured 2026-08-28 by R1 stage 1: `canon/env-names.ts`, the
    // one owner of the Easy/OpenClaw environment-name pairs. It is a leaf (no imports
    // of its own) and it is reached from `infra/home-dir.ts`, which every graph here
    // already pulls, so the cost is exactly one module and it lands everywhere. The
    // alternatives were worse: restating the EASY_HOME pair inside home-dir.ts splits
    // the owner, and putting it in config-path.ts makes a cycle (config-path already
    // imports home-dir).
    { subpath: "easy-orchestration", modules: 3 },
    { subpath: "easy-routing", modules: 4 },
    { subpath: "easy-paths", modules: 5 },
    { subpath: "easy-infra", modules: 7 },
    { subpath: "easy-platform", modules: 7 },
    { subpath: "easy-gateway", modules: 380 },
    // 3,486 is most of the anthropic entry's own 4,200 ceiling. Both of these reach it
    // through the config graph, which pulls the plugin runtime; neither reaches a channel
    // extension, which is the line that matters, but neither is cheap either.
    { subpath: "easy-agents", modules: 3487 },
    { subpath: "easy-config", modules: 3487 },
    {
      subpath: "easy-session-files",
      modules: 3538,
      // KNOWN EXCEPTION, measured 2026-08-28. Reaches
      // extensions/discord/src/session-key-normalization.ts through config/sessions'
      // explicit-session-key normalisation.
      reachesChannelExtension: "config/sessions -> explicit-session-key-normalization",
    },
    {
      subpath: "easy-sessions",
      // 8,679 measured by chunk 01; +5 measured by chunk 02 (2026-08-28): the orchestration
      // store's three files (easy-db/orchestration-store, -schema, -store-path), reached
      // because infra/webhook-endpoints now uses the store's one connection instead of its
      // own, plus platform/build-info (the store stamps the build that has the file) and
      // agents/policy/system-agents (the migrator repairs the System tag), both imported by
      // nothing else in this graph.
      modules: 8685,
      // KNOWN EXCEPTION, measured 2026-08-28 and reported rather than patched over. 8,679
      // modules is the 2026-08-13 incident's own number. surface-presence imports the
      // gateway's system-entry writer, and that writer's graph reaches every channel
      // extension by 772 distinct paths -- through config/sessions, the plugins runtime and
      // the provider catalogue, none of which chunk 01 owns. Cutting the agent runner's two
      // channel-barrel imports does NOT clear it: signal alone stays reachable by seven
      // paths, the next through pi-embedded-runner/run/attempt.ts.
      reachesChannelExtension: "surface-presence -> gateway/system-entry",
    },
  ];

describe("migration seam import graph budget", () => {
  const graphs = new Map<string, Graph>();

  beforeAll(async () => {
    for (const seam of SEAM_BUDGETS) {
      graphs.set(seam.subpath, await buildGraph(`src/plugin-sdk/${seam.subpath}.ts`));
    }
  }, 300_000);

  for (const seam of SEAM_BUDGETS) {
    const channelRule = FORBIDDEN.find((rule) => rule.label === "channel extensions")!;

    if (seam.reachesChannelExtension) {
      it(`records ${seam.subpath} as the known channel-extension exception`, () => {
        const graph = graphs.get(seam.subpath)!;
        const hit = graph.inputs.find((name) => channelRule.pattern.test(name));
        // Asserted as PRESENT on purpose: when the underlying edge is fixed this fails,
        // which is the prompt to delete the exception rather than let it rot.
        expect(hit, `${seam.subpath} no longer reaches a channel extension -- delete this exception`).toBeTruthy();
      });
      continue;
    }

    it(`${seam.subpath} does not reach a channel extension`, () => {
      const graph = graphs.get(seam.subpath)!;
      const hit = graph.inputs.find((name) => channelRule.pattern.test(name));
      expect(
        hit
          ? `src/plugin-sdk/${seam.subpath}.ts reaches a channel extension:\n  ${graph.chainTo(hit)}`
          : null,
      ).toBeNull();
    });
  }

  for (const seam of SEAM_BUDGETS) {
    it(`${seam.subpath} stays within its module budget`, () => {
      const graph = graphs.get(seam.subpath)!;
      expect(
        graph.inputs.length,
        `src/plugin-sdk/${seam.subpath}.ts pulls ${graph.inputs.length} modules (budget ${seam.modules})`,
      ).toBeLessThanOrEqual(seam.modules);
    });
  }
});
