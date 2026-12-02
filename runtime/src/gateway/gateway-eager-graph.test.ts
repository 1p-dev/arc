import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Metafile } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Guard for the gateway's EAGER module graph: everything `import("../gateway-cli.js")`
 * (the `cli-subcli(gateway)` boot step, `cli/program/register.subclis.ts`) loads and
 * evaluates before the gateway can log, listen or become ready. On tenant-1a2b3c4e
 * (v0.3.270, a contended Kubernetes node) that step took 11.3 s of a 32 s boot; on a dev
 * box it is about 3 s, and the tenant multiplies it by about four.
 *
 * On 2026-09-28 (lane {gml}) the modules below were moved behind a dynamic import at
 * their point of use, because nothing needs them to reach listen or ready: a channel
 * SDK loads when that channel sends or starts, the backup zip machinery when someone
 * exports or imports, the MCP client when a bundle MCP server or the Chrome tool starts,
 * and so on. Together they were about 0.65 s of the dev-box import (2.93 s -> 2.28 s,
 * median of seven). Each crept in through one static import, usually a light barrel
 * that re-exports a heavy module (`extensions/whatsapp/src/runtime-api.ts` re-exporting
 * the Baileys client cost about 9 MB of source), so this walks the real graph rather
 * than checking files one at a time.
 *
 * The walk follows esbuild's metafile from the CLI entry along STATIC edges only
 * (`import-statement`, `require-call`). A dynamic import is the lazy boundary, so its
 * target is allowed. The shipped bundle is rolldown's, not esbuild's, but a static
 * import is eager in both, and the build's own `[INEFFECTIVE_DYNAMIC_IMPORT]` check fails
 * when a dynamic import is undone by a static one in the same chunk.
 *
 * If a rule fails, the message names the static chain that pulls the module in. Import
 * the light module the caller needs instead of the barrel, or load the heavy one where
 * it is used (`shared/lazy-runtime.ts`), rather than removing the rule.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const GATEWAY = "src/cli/gateway-cli.ts";
// `cli/gateway-cli/run.ts` loads `src/gateway/server.ts` dynamically so non-run
// `1p gateway` CLI subcommands (status, call, probe, health) never evaluate
// `server.impl.ts` or launch hosted apps (T-9e22f0779c10, #820). Walking
// `GATEWAY_SERVER` directly keeps the deferred-SDK guard enforcing the gateway
// server's own eager boot graph across that lazy boundary.
const GATEWAY_SERVER = "src/gateway/server.ts";
// The WhatsApp plugin's entry loads before listen too: every instance's seed convergence
// lists it in `plugins.load.paths`. Core reaches the Baileys client through jiti
// (`plugins/runtime/runtime-whatsapp-boundary.ts`), which no metafile shows, so the rule
// for it is checked from this entry, where `channel.ts` imports it dynamically.
const WHATSAPP_PLUGIN = "extensions/whatsapp/index.ts";
const ENTRIES = [GATEWAY, GATEWAY_SERVER, WHATSAPP_PLUGIN];

/** A package under node_modules, in either the hoisted or the pnpm layout. */
function npm(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`(^|/)node_modules/(\\.pnpm/[^/]+/node_modules/)?${escaped}/`);
}

const DEFERRED: Array<{ label: string; patterns: RegExp[]; entries?: string[] }> = [
  {
    label: "WhatsApp Baileys client",
    patterns: [
      npm("@whiskeysockets/baileys"),
      npm("whatsapp-rust-bridge"),
      /^extensions\/whatsapp\/src\/channel\.runtime\.ts$/,
    ],
    entries: [GATEWAY, GATEWAY_SERVER, WHATSAPP_PLUGIN],
  },
  { label: "LINE SDK", patterns: [npm("@line/bot-sdk")] },
  { label: "Slack web client", patterns: [npm("@slack/web-api")] },
  {
    label: "MCP client SDK",
    patterns: [
      /^src\/agents\/mcp-client\.runtime\.ts$/,
      /(^|\/)node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?@modelcontextprotocol\/sdk\/dist\/[^/]+\/client\//,
    ],
  },
  {
    label: "backup export and import",
    patterns: [/^src\/backup\/(export|import)\.ts$/, npm("archiver"), npm("yauzl")],
  },
  { label: "JSZip", patterns: [npm("jszip")] },
  { label: "sandbox browser bridge (express)", patterns: [/^src\/browser\/bridge-server\.ts$/, npm("express")] },
];

const STATIC_KINDS = new Set(["import-statement", "require-call"]);

type Walk = { reached: Set<string>; chainTo: (target: string) => string };

function walk(inputs: Metafile["inputs"], entryKey: string, followEdge: (kind: string) => boolean): Walk {
  const parent = new Map<string, string | null>([[entryKey, null]]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    for (const imported of inputs[current]?.imports ?? []) {
      if (!followEdge(imported.kind) || !inputs[imported.path] || parent.has(imported.path)) {
        continue;
      }
      parent.set(imported.path, current);
      queue.push(imported.path);
    }
  }
  return {
    reached: new Set(parent.keys()),
    chainTo: (target) => {
      const chain: string[] = [];
      let cursor: string | null | undefined = target;
      while (cursor) {
        chain.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      return chain.toReversed().join("\n  -> ");
    },
  };
}

function firstMatch(reached: Set<string>, patterns: RegExp[]): string | undefined {
  for (const name of reached) {
    if (patterns.some((pattern) => pattern.test(name))) {
      return name;
    }
  }
  return undefined;
}

describe("gateway eager import graph", () => {
  const eager = new Map<string, Walk>();
  const everything = new Map<string, Walk>();
  let metaInputs: Metafile["inputs"] = {};

  beforeAll(async () => {
    const result = await build({
      entryPoints: ENTRIES.map((entry) => resolve(REPO_ROOT, entry)),
      bundle: true,
      platform: "node",
      format: "esm",
      metafile: true,
      write: false,
      outdir: resolve(REPO_ROOT, "node_modules/.cache/gateway-eager-graph"),
      logLevel: "silent",
      absWorkingDir: REPO_ROOT,
      loader: { ".node": "copy" },
      external: ["@node-llama-cpp/*", "chromium-bidi/*"],
    });
    const inputs = result.metafile.inputs;
    metaInputs = inputs;
    for (const entry of ENTRIES) {
      if (!inputs[entry]) {
        throw new Error(`entry ${entry} missing from metafile`);
      }
      eager.set(
        entry,
        walk(inputs, entry, (kind) => STATIC_KINDS.has(kind)),
      );
      everything.set(
        entry,
        walk(inputs, entry, () => true),
      );
    }
  }, 180_000);

  // Re-aimed at the lazy boundary (D-1202-pr-820-eager-graph-guard): `run.ts`
  // imports `gateway/server.ts` dynamically so non-run `1p gateway` CLI
  // subcommands never pull `server.impl.ts` in eagerly, while the gateway
  // server's own graph remains reachable through that dynamic edge for the
  // bundler and for the deferred-SDK rules below.
  it("reaches the gateway server only through run.ts's dynamic import and walks the server graph eagerly", () => {
    const cliEager = eager.get(GATEWAY);
    const cliAll = everything.get(GATEWAY);
    const serverEager = eager.get(GATEWAY_SERVER);
    const runImports = metaInputs["src/cli/gateway-cli/run.ts"]?.imports ?? [];

    expect(cliEager?.reached.has("src/gateway/server.impl.ts")).toBe(false);
    expect(
      runImports.some((edge) => edge.kind === "dynamic-import" && edge.path === GATEWAY_SERVER),
      "src/cli/gateway-cli/run.ts must reach src/gateway/server.ts via a dynamic import",
    ).toBe(true);
    expect(cliAll?.reached.has("src/gateway/server.impl.ts")).toBe(true);
    expect(serverEager?.reached.has("src/gateway/server.impl.ts")).toBe(true);
    expect(serverEager?.reached.size).toBeGreaterThan(1000);
  });

  for (const rule of DEFERRED) {
    it(`loads the ${rule.label} only on first use`, () => {
      const entries = rule.entries ?? [GATEWAY, GATEWAY_SERVER];
      // The rule must name modules one of its entries really loads later, or it guards nothing.
      const lazily = entries.map((entry) => firstMatch(everything.get(entry)?.reached ?? new Set(), rule.patterns));
      expect(
        lazily.find((hit) => hit !== undefined),
        `${rule.label}: no pattern matches the full graph`,
      ).toBeDefined();
      for (const entry of entries) {
        const walked = eager.get(entry);
        const hit = walked ? firstMatch(walked.reached, rule.patterns) : undefined;
        expect(hit && walked ? `${entry} loads the ${rule.label} eagerly:\n  ${walked.chainTo(hit)}` : null).toBeNull();
      }
    });
  }
});
