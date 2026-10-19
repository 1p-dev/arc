import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  createPptxPreviewService,
  isPowerPointPath,
  type PptxPreviewRunner,
} from "../../runtime/src/workspaces/pptx-preview.js";

const tempRoots: string[] = [];
/** The LibreOffice a test's service runs; the runner is a fake, so it is never executed. */
const SOFFICE = "/opt/lo/soffice";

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
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });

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
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot: join(root, "cache"), runner });

    await expect(service.renderPdf(input)).rejects.toThrow("only accepts .pptx or .ppt");
    expect(runner).not.toHaveBeenCalled();
  });

  // --- pins added by plugin-migration chunk 23 before the module moved, sized
  // to the logic: the argument shape, the executable precedence, the refusals,
  // the failure paths and the stale-cache sweep. Run unchanged after the move.

  async function deckRoot(): Promise<{ root: string; input: string; cacheRoot: string }> {
    const root = await mkdtemp(join(tmpdir(), "pptx-preview-test-"));
    tempRoots.push(root);
    const input = join(root, "deck.pptx");
    await writeFile(input, "editable deck");
    return { root, input, cacheRoot: join(root, "cache") };
  }

  function producingRunner() {
    return vi.fn<PptxPreviewRunner>(async (_executable, args) => {
      const outDir = args[args.indexOf("--outdir") + 1];
      const source = args[args.length - 1];
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, `${basename(source, extname(source))}.pdf`), "%PDF-1.7 preview");
    });
  }

  it("invokes LibreOffice headless with a private profile, a work dir under the cache and the source last", async () => {
    const { input, cacheRoot } = await deckRoot();
    const runner = producingRunner();
    const service = createPptxPreviewService({ cacheRoot, runner, sofficePath: "/opt/lo/soffice", timeoutMs: 1234 });
    await service.renderPdf(input);
    expect(runner).toHaveBeenCalledTimes(1);
    const [executable, args, options] = runner.mock.calls[0]!;
    expect(executable).toBe("/opt/lo/soffice");
    expect(options).toEqual({ timeoutMs: 1234, cwd: args[9] });
    expect(args.slice(0, 5)).toEqual(["--headless", "--nologo", "--nodefault", "--nolockcheck", "--nofirststartwizard"]);
    expect(args[5]).toMatch(/^-env:UserInstallation=file:\/\/.*lo-profile$/);
    expect(args.slice(6, 9)).toEqual(["--convert-to", "pdf", "--outdir"]);
    expect(args[9]).toMatch(new RegExp(`^${cacheRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.work-`));
    expect(args[10]).toBe(input);
    expect(args).toHaveLength(11);
  });

  it("seeds the private profile, no macros and no network, before LibreOffice starts", async () => {
    const { input, cacheRoot } = await deckRoot();
    let settings = "";
    const runner = vi.fn<PptxPreviewRunner>(async (executable, args, options) => {
      const profile = new URL(args[5]!.slice("-env:UserInstallation=".length));
      settings = await readFile(join(profile.pathname, "user", "registrymodifications.xcu"), "utf8");
      await producingRunner()(executable, args, options);
    });
    await createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner }).renderPdf(input);
    expect(settings).toContain('oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value>');
    expect(settings).toContain('oor:name="ooInetProxyType" oor:op="fuse"><value>2</value>');
  });

  it("takes the executable from the option, then PLAYER_ONE_SOFFICE_PATH, then a fixed system path, never soffice on PATH", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = producingRunner();
    // An executable the env override can name, and a soffice planted on PATH, as an agent could in the tools tree.
    const envSoffice = join(root, "env-soffice");
    await writeFile(envSoffice, "#!/bin/sh\n");
    await chmod(envSoffice, 0o755);
    const plantedDir = join(root, "tools-bin");
    await mkdir(plantedDir);
    await writeFile(join(plantedDir, "soffice"), "#!/bin/sh\n");
    await chmod(join(plantedDir, "soffice"), 0o755);
    vi.stubEnv("PATH", `${plantedDir}:${process.env.PATH ?? ""}`);
    vi.stubEnv("PLAYER_ONE_SOFFICE_PATH", envSoffice);
    let systemOutcome: string;
    try {
      await createPptxPreviewService({ cacheRoot: join(cacheRoot, "a"), runner, sofficePath: " /opt/lo/soffice " }).renderPdf(input);
      await createPptxPreviewService({ cacheRoot: join(cacheRoot, "b"), runner }).renderPdf(input);
      vi.stubEnv("PLAYER_ONE_SOFFICE_PATH", "");
      systemOutcome = await createPptxPreviewService({ cacheRoot: join(cacheRoot, "c"), runner })
        .renderPdf(input)
        .then(() => "converted", (error: Error) => error.message);
    } finally {
      vi.unstubAllEnvs();
    }
    const executables = runner.mock.calls.map((call) => call[0]);
    expect(executables.slice(0, 2)).toEqual(["/opt/lo/soffice", envSoffice]);
    // With no override this host's own LibreOffice runs, from a fixed absolute path, or the preview says there is none.
    if (systemOutcome === "converted") {
      expect(executables[2]).toMatch(/^\//);
      expect(executables[2]).not.toBe(join(plantedDir, "soffice"));
    } else {
      expect(systemOutcome).toBe("LibreOffice is not installed on this host");
      expect(executables).toHaveLength(2);
    }
  });

  it("refuses a source above the byte cap and a source that is not a file, before any conversion", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = producingRunner();
    await expect(
      createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner, maxSourceBytes: 4 }).renderPdf(input),
    ).rejects.toThrow("exceeds 4 bytes");
    const directory = join(root, "folder.pptx");
    await mkdir(directory);
    await expect(createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner }).renderPdf(directory)).rejects.toThrow(
      "source is not a file",
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it("fails when LibreOffice produces no PDF, clears the in-flight slot so a retry converts again, and leaves no work dir behind", async () => {
    const { input, cacheRoot } = await deckRoot();
    const runner = vi.fn<PptxPreviewRunner>(async () => {});
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });
    await expect(service.renderPdf(input)).rejects.toThrow("did not produce a PDF preview");
    await expect(service.renderPdf(input)).rejects.toThrow("did not produce a PDF preview");
    expect(runner).toHaveBeenCalledTimes(2);
    expect((await readdir(cacheRoot)).filter((entry) => entry.startsWith(".work-"))).toEqual([]);
  });

  it("propagates a converter failure and still cleans its work dir", async () => {
    const { input, cacheRoot } = await deckRoot();
    const runner = vi.fn<PptxPreviewRunner>(async () => {
      throw new Error("soffice exited 1");
    });
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });
    await expect(service.renderPdf(input)).rejects.toThrow("soffice exited 1");
    expect((await readdir(cacheRoot)).filter((entry) => entry.startsWith(".work-"))).toEqual([]);
  });

  it("keeps the cache private and stores the PDF read-only to the owner", async () => {
    const { input, cacheRoot } = await deckRoot();
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner: producingRunner() });
    const pdf = await service.renderPdf(input);
    expect((await stat(cacheRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(pdf)).mode & 0o777).toBe(0o600);
  });

  it("sweeps cached PDFs older than the max age on the next render and leaves fresh ones and other files", async () => {
    const { input, cacheRoot } = await deckRoot();
    await mkdir(cacheRoot, { recursive: true });
    const stale = join(cacheRoot, "stale.pdf");
    const fresh = join(cacheRoot, "fresh.pdf");
    const other = join(cacheRoot, "notes.txt");
    await writeFile(stale, "%PDF old");
    await writeFile(fresh, "%PDF new");
    await writeFile(other, "not a pdf");
    const old = new Date(Date.now() - 10_000);
    await utimes(stale, old, old);
    await utimes(other, old, old);
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner: producingRunner(), cacheMaxAgeMs: 1_000 });
    await service.renderPdf(input);
    // The sweep is fire-and-forget; give it a turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const entries = (await readdir(cacheRoot)).toSorted();
    expect(entries).not.toContain("stale.pdf");
    expect(entries).toContain("fresh.pdf");
    expect(entries).toContain("notes.txt");
  });
});
