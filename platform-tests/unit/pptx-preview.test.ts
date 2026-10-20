import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  createPptxPreviewService,
  isPowerPointPath,
  type PptxPreview,
  type PptxPreviewRunner,
} from "../../runtime/src/workspaces/pptx-preview.js";

const tempRoots: string[] = [];
/** The LibreOffice a test's service runs; the runner is a fake, so it is never executed. */
const SOFFICE = "/opt/lo/soffice";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

/** A workspace with one deck in it, and a cache beside the workspace. */
async function deckRoot(
  content = "editable deck",
): Promise<{ root: string; input: string; cacheRoot: string }> {
  const base = await scratch("pptx-preview-test-");
  const root = join(base, "workspace");
  await mkdir(root);
  const input = join(root, "deck.pptx");
  await writeFile(input, content);
  return { root, input, cacheRoot: join(base, "cache") };
}

/** Writes the PDF LibreOffice would, carrying the bytes it was given so a test can see what was converted. */
function producingRunner() {
  return vi.fn<PptxPreviewRunner>(async (_executable, args) => {
    const outDir = args[args.indexOf("--outdir") + 1];
    const source = args[args.length - 1];
    await mkdir(outDir, { recursive: true });
    await writeFile(
      join(outDir, `${basename(source, extname(source))}.pdf`),
      `%PDF-1.7 from ${await readFile(source, "utf8")}`,
    );
  });
}

function pdfOf(preview: PptxPreview): string {
  if (preview.kind !== "pdf") {
    throw new Error(`expected a PDF, got ${preview.reason}`);
  }
  return preview.path;
}

describe("PowerPoint preview conversion", () => {
  it("recognises current and legacy PowerPoint extensions", () => {
    expect(isPowerPointPath("deck.pptx")).toBe(true);
    expect(isPowerPointPath("DECK.PPT")).toBe(true);
    expect(isPowerPointPath("deck.pdf")).toBe(false);
  });

  it("deduplicates concurrent conversion and reuses the PDF cached under the deck's bytes", async () => {
    const { root, input, cacheRoot } = await deckRoot("editable deck v1");
    const runner = producingRunner();
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });

    const [first, concurrent] = await Promise.all([
      service.renderPdf({ root, path: input }),
      service.renderPdf({ root, path: input }),
    ]);
    expect(concurrent).toEqual(first);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(await readFile(pdfOf(first), "utf8")).toBe("%PDF-1.7 from editable deck v1");

    expect(await service.renderPdf({ root, path: input })).toEqual(first);
    expect(runner).toHaveBeenCalledTimes(1);

    await writeFile(input, "editable deck v2");
    const updated = await service.renderPdf({ root, path: input });
    expect(pdfOf(updated)).not.toBe(pdfOf(first));
    expect(await readFile(pdfOf(updated), "utf8")).toBe("%PDF-1.7 from editable deck v2");
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by the bytes alone: the same deck at another path is one conversion", async () => {
    const { root, input, cacheRoot } = await deckRoot("shared bytes");
    const copy = join(root, "copy of deck.pptx");
    await writeFile(copy, "shared bytes");
    const runner = producingRunner();
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });
    const first = await service.renderPdf({ root, path: input });
    expect(await service.renderPdf({ root, path: copy })).toEqual(first);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("rejects non-PowerPoint sources before invoking LibreOffice", async () => {
    const { root, cacheRoot } = await deckRoot();
    const input = join(root, "notes.txt");
    await writeFile(input, "not a deck");
    const runner = vi.fn<PptxPreviewRunner>();
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });

    await expect(service.renderPdf({ root, path: input })).rejects.toThrow(
      "only accepts .pptx or .ppt",
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it.each([
    {
      what: "a link at the deck",
      plant: async (root: string, outside: string) => {
        await symlink(join(outside, "secret.pptx"), join(root, "linked.pptx"));
        return join(root, "linked.pptx");
      },
    },
    {
      what: "a link to a folder on the way",
      plant: async (root: string, outside: string) => {
        await symlink(outside, join(root, "linked-folder"));
        return join(root, "linked-folder", "secret.pptx");
      },
    },
    {
      what: "a path outside the workspace",
      plant: async (_root: string, outside: string) => join(outside, "secret.pptx"),
    },
    {
      what: "a folder named like a deck",
      plant: async (root: string) => {
        await mkdir(join(root, "folder.pptx"));
        return join(root, "folder.pptx");
      },
    },
  ])("refuses $what as unsafe, and LibreOffice never runs", async ({ plant }) => {
    const { root, cacheRoot } = await deckRoot();
    const outside = await scratch("pptx-preview-outside-");
    await writeFile(join(outside, "secret.pptx"), "outside the workspace");
    const runner = producingRunner();
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });

    expect(await service.renderPdf({ root, path: await plant(root, outside) })).toEqual({
      kind: "refused",
      reason: "unsafe",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("answers a deck that is not there as missing", async () => {
    const { root, cacheRoot } = await deckRoot();
    const service = createPptxPreviewService({
      sofficePath: SOFFICE,
      cacheRoot,
      runner: producingRunner(),
    });
    expect(await service.renderPdf({ root, path: join(root, "gone.pptx") })).toEqual({
      kind: "refused",
      reason: "missing",
    });
  });

  // --- pins added by plugin-migration chunk 23 before the module moved, sized
  // to the logic: the argument shape, the executable precedence, the refusals,
  // the failure paths and the stale-cache sweep; reshaped on 2026-10-20 when
  // LibreOffice moved from the workspace path to a private copy.

  it("invokes LibreOffice headless with a private profile, on a private copy of the deck, never the workspace path", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    let converted = "";
    const runner = vi.fn<PptxPreviewRunner>(async (executable, args, options) => {
      converted = await readFile(args[10]!, "utf8");
      await producingRunner()(executable, args, options);
    });
    const service = createPptxPreviewService({
      cacheRoot,
      runner,
      sofficePath: "/opt/lo/soffice",
      timeoutMs: 1234,
    });
    await service.renderPdf({ root, path: input });
    expect(runner).toHaveBeenCalledTimes(1);
    const [executable, args, options] = runner.mock.calls[0]!;
    expect(executable).toBe("/opt/lo/soffice");
    expect(options.timeoutMs).toBe(1234);
    expect(options.cwd).toMatch(
      new RegExp(`^${cacheRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.work-`),
    );
    expect(args.slice(0, 5)).toEqual([
      "--headless",
      "--nologo",
      "--nodefault",
      "--nolockcheck",
      "--nofirststartwizard",
    ]);
    expect(args[5]).toMatch(/^-env:UserInstallation=file:\/\/.*lo-profile$/);
    expect(args.slice(6, 9)).toEqual(["--convert-to", "pdf", "--outdir"]);
    expect(args[9]).toBe(join(options.cwd, "out"));
    expect(args[10]).toBe(join(options.cwd, "document.pptx"));
    expect(args).not.toContain(input);
    expect(converted).toBe("editable deck");
    expect(args).toHaveLength(11);
  });

  it("seeds the private profile, no macros and no network, before LibreOffice starts", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    let settings = "";
    const runner = vi.fn<PptxPreviewRunner>(async (executable, args, options) => {
      const profile = new URL(args[5]!.slice("-env:UserInstallation=".length));
      settings = await readFile(
        join(profile.pathname, "user", "registrymodifications.xcu"),
        "utf8",
      );
      await producingRunner()(executable, args, options);
    });
    await createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner }).renderPdf({
      root,
      path: input,
    });
    expect(settings).toContain(
      'oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value>',
    );
    expect(settings).toContain('oor:name="ooInetProxyType" oor:op="fuse"><value>2</value>');
  });

  it("takes the executable from the option, then PLAYER_ONE_SOFFICE_PATH, then a fixed system path, never soffice on PATH", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = producingRunner();
    // An executable the env override can name, and a soffice planted on PATH, as an agent could in the tools tree.
    const tools = await scratch("pptx-preview-tools-");
    const envSoffice = join(tools, "env-soffice");
    await writeFile(envSoffice, "#!/bin/sh\n");
    await chmod(envSoffice, 0o755);
    const plantedDir = join(tools, "tools-bin");
    await mkdir(plantedDir);
    await writeFile(join(plantedDir, "soffice"), "#!/bin/sh\n");
    await chmod(join(plantedDir, "soffice"), 0o755);
    vi.stubEnv("PATH", `${plantedDir}:${process.env.PATH ?? ""}`);
    vi.stubEnv("PLAYER_ONE_SOFFICE_PATH", envSoffice);
    const source = { root, path: input };
    let systemOutcome: string;
    try {
      await createPptxPreviewService({
        cacheRoot: join(cacheRoot, "a"),
        runner,
        sofficePath: " /opt/lo/soffice ",
      }).renderPdf(source);
      await createPptxPreviewService({ cacheRoot: join(cacheRoot, "b"), runner }).renderPdf(source);
      vi.stubEnv("PLAYER_ONE_SOFFICE_PATH", "");
      systemOutcome = await createPptxPreviewService({ cacheRoot: join(cacheRoot, "c"), runner })
        .renderPdf(source)
        .then(
          () => "converted",
          (error: Error) => error.message,
        );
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

  it("refuses a source above the byte cap before any conversion", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = producingRunner();
    const service = createPptxPreviewService({
      sofficePath: SOFFICE,
      cacheRoot,
      runner,
      maxSourceBytes: 4,
    });
    expect(await service.renderPdf({ root, path: input })).toEqual({
      kind: "refused",
      reason: "too_large",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("fails when LibreOffice produces no PDF, clears the in-flight slot so a retry converts again, and leaves no work dir behind", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = vi.fn<PptxPreviewRunner>(async () => {});
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });
    await expect(service.renderPdf({ root, path: input })).rejects.toThrow(
      "LibreOffice did not produce a PDF",
    );
    await expect(service.renderPdf({ root, path: input })).rejects.toThrow(
      "LibreOffice did not produce a PDF",
    );
    expect(runner).toHaveBeenCalledTimes(2);
    expect((await readdir(cacheRoot)).filter((entry) => entry.startsWith(".work-"))).toEqual([]);
  });

  it("propagates a converter failure and still cleans its work dir", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const runner = vi.fn<PptxPreviewRunner>(async () => {
      throw new Error("soffice exited 1");
    });
    const service = createPptxPreviewService({ sofficePath: SOFFICE, cacheRoot, runner });
    await expect(service.renderPdf({ root, path: input })).rejects.toThrow("soffice exited 1");
    expect((await readdir(cacheRoot)).filter((entry) => entry.startsWith(".work-"))).toEqual([]);
  });

  it("keeps the cache private and stores the PDF read-only to the owner", async () => {
    const { root, input, cacheRoot } = await deckRoot();
    const service = createPptxPreviewService({
      sofficePath: SOFFICE,
      cacheRoot,
      runner: producingRunner(),
    });
    const pdf = pdfOf(await service.renderPdf({ root, path: input }));
    expect((await stat(cacheRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(pdf)).mode & 0o777).toBe(0o600);
  });

  it("sweeps cached PDFs older than the max age on the next render and leaves fresh ones and other files", async () => {
    const { root, input, cacheRoot } = await deckRoot();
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
    const service = createPptxPreviewService({
      sofficePath: SOFFICE,
      cacheRoot,
      runner: producingRunner(),
      cacheMaxAgeMs: 1_000,
    });
    await service.renderPdf({ root, path: input });
    // The sweep is fire-and-forget; give it a turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const entries = (await readdir(cacheRoot)).toSorted();
    expect(entries).not.toContain("stale.pdf");
    expect(entries).toContain("fresh.pdf");
    expect(entries).toContain("notes.txt");
  });

  it("sweeps work directories a crash left behind, past the deadline, and leaves live ones and links alone", async () => {
    // The cache is on the persistent state volume now, out of the managed temp reaper's reach (round-2 review, R2).
    const { root, input, cacheRoot } = await deckRoot();
    await mkdir(cacheRoot, { recursive: true });
    const orphan = join(cacheRoot, ".work-orphan");
    const live = join(cacheRoot, ".work-live");
    await mkdir(join(orphan, "out"), { recursive: true });
    await writeFile(join(orphan, "document.pptx"), "a deck copy a crash left behind");
    await mkdir(live);
    const elsewhere = await scratch("pptx-preview-elsewhere-");
    await writeFile(join(elsewhere, "keep.txt"), "not the cache's");
    const link = join(cacheRoot, ".work-link");
    await symlink(elsewhere, link);
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(orphan, longAgo, longAgo);
    const service = createPptxPreviewService({
      sofficePath: SOFFICE,
      cacheRoot,
      runner: producingRunner(),
      timeoutMs: 1_000,
    });
    await service.renderPdf({ root, path: input });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const entries = await readdir(cacheRoot);
    expect(entries).not.toContain(".work-orphan");
    expect(entries).toContain(".work-live");
    expect(entries).toContain(".work-link");
    expect(await readFile(join(elsewhere, "keep.txt"), "utf8")).toBe("not the cache's");
  });
});
