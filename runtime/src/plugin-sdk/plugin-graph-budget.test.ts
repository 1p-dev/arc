import { readdirSync, readFileSync } from "node:fs";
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
    pattern:
      /^extensions\/(whatsapp|discord|slack|telegram|signal|matrix|irc|line|msteams|email)\//,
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
 * plugin code that runs in the runtime process and, in the plugin test lane, by suites
 * whose aliases cover only a handful of subpaths, so an accidental edge into an extension
 * surfaces there as "cannot find package easy/plugin-sdk/<something>" in a file the
 * suite has never heard of.
 *
 * Ceilings are the measured size of each graph at the time of writing, with no slack, per
 * the convention on the budget above: raise one only with a measurement showing the added
 * modules are genuinely needed.
 */
type SeamBudget = {
  subpath: string;
  modules: number;
  reachesChannelExtension?: string;
  /** Why the graph is the size it is. One string or a list of lines. */
  note?: string | string[];
};

const BUDGET_DIR = resolve(HERE, "budgets");

/**
 * The seam budgets, ONE FILE PER SEAM in `budgets/`, assembled here.
 *
 * This was an array literal that `add-seam` appended to, so every lane's row
 * landed on the same line -- the last one before the closing bracket -- and two
 * lanes measuring two unrelated seams on the same afternoon could not both land
 * without a rebase conflict (three times on 2026-08-29, across this file and the
 * other registration points). A row is now a file named for its seam, so two
 * lanes write two different files and git has nothing to reconcile. It also puts
 * the number and the justification for it in one place that dies with the seam.
 *
 * The row is a CEILING, asserted with `toBeLessThanOrEqual`, not an equality:
 * a graph that shrinks is fine and a graph that grows past its budget is the
 * failure. `reachesChannelExtension` is the opposite -- asserted PRESENT, so
 * fixing the underlying edge fails the test and prompts deleting the exception.
 *
 * +1 on EVERY seam, measured 2026-08-28 by R1 stage 1: `canon/env-names.ts`, the
 * one owner of the Easy/OpenClaw environment-name pairs. It is a leaf (no imports
 * of its own) and it is reached from `infra/home-dir.ts`, which every graph here
 * already pulls, so the cost is exactly one module and it lands everywhere. The
 * alternatives were worse: restating the EASY_HOME pair inside home-dir.ts splits
 * the owner, and putting it in config-path.ts makes a cycle (config-path already
 * imports home-dir).
 */
const SEAM_BUDGETS: SeamBudget[] = readdirSync(BUDGET_DIR)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => {
    const budget = JSON.parse(readFileSync(resolve(BUDGET_DIR, file), "utf8")) as SeamBudget;
    const expected = file.slice(0, -".json".length);
    if (budget.subpath !== expected) {
      throw new Error(`budgets/${file} declares subpath "${budget.subpath}"`);
    }
    return budget;
  });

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
        expect(
          hit,
          `${seam.subpath} no longer reaches a channel extension -- delete this exception`,
        ).toBeTruthy();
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
