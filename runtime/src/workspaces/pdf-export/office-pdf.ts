/**
 * An Office or OpenDocument file to PDF with headless LibreOffice, for a
 * workspace file's "Download as PDF" and for the PowerPoint preview
 * (`../pptx-preview.ts`).
 *
 * The converter never touches the workspace: each caller copies the file
 * through the safe reader into the run's own work directory under a fixed
 * name, and LibreOffice opens that copy. That keeps LibreOffice's lock and
 * backup files out of the workspace (and out of the watcher's reloads), and a
 * link swapped in after the check has nothing left to point at. Before
 * 2026-10-20 the preview handed LibreOffice the workspace path a moment after
 * checking it, and a link swapped in meanwhile was followed (adversarial
 * review of Download as PDF).
 */
import { open, readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { OfficeModule } from "../../infra/system-soffice.js";
import { runSoffice, seedSofficeProfile, sofficePdfArgs } from "./soffice-run.js";

/** Which LibreOffice application converts each extension. */
export const OFFICE_EXTENSION_MODULES: Readonly<Record<string, OfficeModule>> = {
  ".docx": "writer",
  ".doc": "writer",
  ".odt": "writer",
  ".rtf": "writer",
  ".xlsx": "calc",
  ".xls": "calc",
  ".ods": "calc",
  ".pptx": "impress",
  ".ppt": "impress",
  ".odp": "impress",
  ".odg": "draw",
};

/** The application a file needs, or undefined when LibreOffice is not how it converts. */
export function officeModuleFor(fileName: string): OfficeModule | undefined {
  return OFFICE_EXTENSION_MODULES[extname(fileName).toLowerCase()];
}

export type OfficeRunner = (
  executable: string,
  args: string[],
  options: { timeoutMs: number; cwd: string },
) => Promise<void>;

export type OfficePdfInput = {
  source: Buffer;
  /** The source's extension, lower case with its dot: LibreOffice picks the import filter by it. */
  extension: string;
  workDir: string;
  sofficePath: string;
  timeoutMs: number;
  runner?: OfficeRunner;
};

/** The name a source takes in its work directory: LibreOffice names the PDF after it. */
export function officeSourceName(extension: string): string {
  return `document${extension}`;
}

/** Whether the file starts as a PDF does; false when it is missing. */
async function startsAsPdf(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) {
    return false;
  }
  try {
    const head = Buffer.alloc(5);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.toString("latin1") === "%PDF-";
  } finally {
    await handle.close();
  }
}

export type OfficeRunInput = {
  /** The source, already in `workDir` (`officeSourceName`). */
  sourcePath: string;
  workDir: string;
  sofficePath: string;
  timeoutMs: number;
  runner?: OfficeRunner;
};

/**
 * Converts a source already copied into the work directory, with a seeded
 * throwaway profile there, and answers the PDF's path inside it. Throws when
 * LibreOffice fails, times out or writes no PDF.
 */
export async function runOfficeConversion(input: OfficeRunInput): Promise<string> {
  const outDir = join(input.workDir, "out");
  const profileDir = join(input.workDir, "lo-profile");
  await mkdir(outDir, { mode: 0o700 });
  await seedSofficeProfile(profileDir);
  await (input.runner ?? runSoffice)(
    input.sofficePath,
    sofficePdfArgs(pathToFileURL(profileDir).href, outDir, input.sourcePath),
    { timeoutMs: input.timeoutMs, cwd: input.workDir },
  );
  const pdfPath = join(outDir, `${basename(input.sourcePath, extname(input.sourcePath))}.pdf`);
  if (!(await startsAsPdf(pdfPath))) {
    throw new Error("LibreOffice did not produce a PDF");
  }
  return pdfPath;
}

/** The PDF's bytes. Throws when LibreOffice fails, times out or writes no PDF. */
export async function convertOfficeToPdf(input: OfficePdfInput): Promise<Buffer> {
  const sourcePath = join(input.workDir, officeSourceName(input.extension));
  await writeFile(sourcePath, input.source, { mode: 0o600 });
  return readFile(await runOfficeConversion({ ...input, sourcePath }));
}
