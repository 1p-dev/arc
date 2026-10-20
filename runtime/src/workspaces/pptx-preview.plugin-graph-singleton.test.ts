import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
 * before either graph evaluates the module. It writes the PDF the real one
 * would, after a pause long enough for the second graph's request to join the
 * first, and counts its invocations in a file. It is a shell script with its
 * counter's path written into it: a converter runs with a bare environment
 * (`pdf-export/soffice-run.ts`), no gateway variables and PATH /usr/bin:/bin,
 * so neither `env node` nor a variable of the test's would reach it. The
 * default service writes into the real managed temp root; the PDF it
 * produces is removed at the end.
 */

const fixture = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pptx-two-graph-"));
  const counter = path.join(root, "invocations.log");
  const fakeSoffice = path.join(root, "soffice");
  fs.writeFileSync(
    fakeSoffice,
    [
      "#!/bin/sh",
      // The source is the last argument; the PDF goes to the directory after --outdir.
      'outdir=""; previous=""',
      'for argument in "$@"; do',
      '  if [ "$previous" = "--outdir" ]; then outdir="$argument"; fi',
      '  previous="$argument"; source="$argument"',
      "done",
      `echo "$source" >> '${counter}'`,
      "sleep 0.4",
      'name=$(basename "$source")',
      `printf '%s' '%PDF-1.7 two-graph preview' > "$outdir/\${name%.*}.pdf"`,
      "",
    ].join("\n"),
  );
  fs.chmodSync(fakeSoffice, 0o755);
  process.env.PLAYER_ONE_SOFFICE_PATH = fakeSoffice;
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
    pluginGraph = await jiti.import<PptxModule>(join(dirname(fileURLToPath(import.meta.url)), "pptx-preview.ts"));
  });

  afterAll(() => {
    for (const pdf of produced) {
      rmSync(pdf, { force: true });
    }
    rmSync(fixture.root, { recursive: true, force: true });
    delete process.env.PLAYER_ONE_SOFFICE_PATH;
  });

  it("loads a genuinely separate copy of the module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make the convergence check trivially true.
    expect(pluginGraph.renderPowerPointPreviewPdf).not.toBe(renderPowerPointPreviewPdf);
  });

  it("runs one conversion for a deck requested from both graphs at once, and serves the cached PDF to either", async () => {
    const deckDir = realpathSync(mkdtempSync(join(tmpdir(), "pptx-two-graph-deck-")));
    const deck = join(deckDir, "board-pack.pptx");
    // The cache is keyed by the deck's bytes, so they are this run's own: a PDF a crashed run left behind is no hit.
    writeFileSync(deck, `two graphs, one deck, ${fixture.root}`);
    chmodSync(deck, 0o600);
    const source = { root: deckDir, path: deck };
    try {
      const [fromGateway, fromPlugin] = await Promise.all([
        renderPowerPointPreviewPdf(source),
        pluginGraph.renderPowerPointPreviewPdf(source),
      ]);
      if (fromGateway.kind !== "pdf" || fromPlugin.kind !== "pdf") {
        throw new Error("expected both graphs to answer the PDF");
      }
      produced.push(fromGateway.path, fromPlugin.path);
      expect(fromPlugin).toEqual(fromGateway);
      expect(readFileSync(fromGateway.path, "utf8")).toBe("%PDF-1.7 two-graph preview");
      // One converter run for the two requests: the in-flight map is shared.
      expect(readFileSync(fixture.counter, "utf8").trim().split("\n")).toHaveLength(1);

      // A later request from the other graph is a cache hit, not a second run.
      expect(await pluginGraph.renderPowerPointPreviewPdf(source)).toEqual(fromGateway);
      expect(readFileSync(fixture.counter, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(deckDir, { recursive: true, force: true });
    }
  });
});
