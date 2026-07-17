import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  createPptxPreviewService,
  isPowerPointPath,
  type PptxPreviewRunner,
} from "../../plugin/src/pptx-preview.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("PowerPoint preview conversion", () => {
  it("recognises current and legacy PowerPoint extensions", () => {
    expect(isPowerPointPath("deck.pptx")).toBe(true);
    expect(isPowerPointPath("DECK.PPT")).toBe(true);
    expect(isPowerPointPath("deck.pdf")).toBe(false);
  });

  it("deduplicates concurrent conversion and reuses the fingerprinted PDF", async () => {
    const root = await mkdtemp(join(tmpdir(), "pptx-preview-test-"));
    tempRoots.push(root);
    const input = join(root, "deck.pptx");
    const cacheRoot = join(root, "cache");
    await writeFile(input, "editable deck v1");

    const runner = vi.fn<PptxPreviewRunner>(async (_executable, args) => {
      const outDirIndex = args.indexOf("--outdir");
      const outDir = args[outDirIndex + 1];
      const source = args[args.length - 1];
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, `${basename(source, extname(source))}.pdf`), "%PDF-1.7 preview");
    });
    const service = createPptxPreviewService({ cacheRoot, runner });

    const [first, concurrent] = await Promise.all([
      service.renderPdf(input),
      service.renderPdf(input),
    ]);
    expect(first).toBe(concurrent);
    expect(runner).toHaveBeenCalledTimes(1);
    expect((await readFile(first, "utf8")).startsWith("%PDF")).toBe(true);

    expect(await service.renderPdf(input)).toBe(first);
    expect(runner).toHaveBeenCalledTimes(1);

    await writeFile(input, "editable deck v2 is larger");
    const updated = await service.renderPdf(input);
    expect(updated).not.toBe(first);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("rejects non-PowerPoint sources before invoking LibreOffice", async () => {
    const root = await mkdtemp(join(tmpdir(), "pptx-preview-test-"));
    tempRoots.push(root);
    const input = join(root, "notes.txt");
    await writeFile(input, "not a deck");
    const runner = vi.fn<PptxPreviewRunner>();
    const service = createPptxPreviewService({ cacheRoot: join(root, "cache"), runner });

    await expect(service.renderPdf(input)).rejects.toThrow("only accepts .pptx or .ppt");
    expect(runner).not.toHaveBeenCalled();
  });
});
