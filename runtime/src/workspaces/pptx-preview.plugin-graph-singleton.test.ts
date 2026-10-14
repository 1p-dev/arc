import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { renderPowerPointPreviewPdf } from "./pptx-preview.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so this module is evaluated a SECOND time in a
 * registry of its own. The default preview service carries the in-flight map
 * that turns two concurrent requests for one deck into one LibreOffice run,
 * and the cleanup clock that keeps the cache sweep to once an hour. Two
 * module-scoped instances would run the converter twice for the same deck and
 * sweep twice as often -- not a crash, a cost nobody would attribute. The
 * default service is held on
 * `resolveGlobalSingleton(Symbol.for("player-one.workspaces.pptx-preview"))` for
 * exactly that reason, and this file is the evidence.
 *
 * The converter is a fake `soffice` reached through PLAYER_ONE_SOFFICE_PATH, set
 * before either graph evaluates the module (the executable is read when the
 * default service is created). It writes the PDF the real one would, after a
 * pause long enough for the second graph's request to join the first, and
 * counts its invocations in a file. The default service writes into the real
 * managed temp root; the fingerprinted PDF it produces is removed at the end.
 */

const fixture = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pptx-two-graph-"));
  const counter = path.join(root, "invocations.log");
  const fakeSoffice = path.join(root, "soffice.mjs");
  fs.writeFileSync(
    fakeSoffice,
    [
      "#!/usr/bin/env node",
      'import { appendFileSync, writeFileSync } from "node:fs";',
      'import { basename, extname, join } from "node:path";',
      "const args = process.argv.slice(2);",
      'const outDir = args[args.indexOf("--outdir") + 1];',
      "const source = args[args.length - 1];",
      'appendFileSync(process.env.PPTX_TWO_GRAPH_COUNTER, source + "\\n");',
      "await new Promise((resolve) => setTimeout(resolve, 400));",
      'writeFileSync(join(outDir, `${basename(source, extname(source))}.pdf`), "%PDF-1.7 two-graph preview");',
      "",
    ].join("\n"),
  );
  fs.chmodSync(fakeSoffice, 0o755);
  process.env.PLAYER_ONE_SOFFICE_PATH = fakeSoffice;
  process.env.PPTX_TWO_GRAPH_COUNTER = counter;
  return { root, counter };
});

type PptxModule = typeof import("./pptx-preview.js");

describe("the PowerPoint preview service across plugin loader module graphs", () => {
  let pluginGraph: PptxModule;
  const produced: string[] = [];

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of this module in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    // The pptx pair left the player-one-workspaces seam with chunk 23's http move;
    // the proof compiles the module by path in the loader's jiti -- the same
    // second evaluation any transitive plugin-graph import gets.
    pluginGraph = (await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "pptx-preview.ts"))) as PptxModule;
  });

  afterAll(() => {
    for (const pdf of produced) {
      rmSync(pdf, { force: true });
    }
    rmSync(fixture.root, { recursive: true, force: true });
    delete process.env.PLAYER_ONE_SOFFICE_PATH;
    delete process.env.PPTX_TWO_GRAPH_COUNTER;
  });

  it("loads a genuinely separate copy of the module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make the convergence check trivially true.
    expect(pluginGraph.renderPowerPointPreviewPdf).not.toBe(renderPowerPointPreviewPdf);
  });

  it("runs one conversion for a deck requested from both graphs at once, and serves the cached PDF to either", async () => {
    const deckDir = mkdtempSync(join(tmpdir(), "pptx-two-graph-deck-"));
    const deck = join(deckDir, "board-pack.pptx");
    writeFileSync(deck, "two graphs, one deck");
    chmodSync(deck, 0o600);
    try {
      const [fromGateway, fromPlugin] = await Promise.all([
        renderPowerPointPreviewPdf(deck),
        pluginGraph.renderPowerPointPreviewPdf(deck),
      ]);
      produced.push(fromGateway, fromPlugin);
      expect(fromPlugin).toBe(fromGateway);
      expect(readFileSync(fromGateway, "utf8")).toBe("%PDF-1.7 two-graph preview");
      // One converter run for the two requests: the in-flight map is shared.
      expect(readFileSync(fixture.counter, "utf8").trim().split("\n")).toHaveLength(1);

      // A later request from the other graph is a cache hit, not a second run.
      expect(await pluginGraph.renderPowerPointPreviewPdf(deck)).toBe(fromGateway);
      expect(readFileSync(fixture.counter, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(deckDir, { recursive: true, force: true });
    }
  });
});
