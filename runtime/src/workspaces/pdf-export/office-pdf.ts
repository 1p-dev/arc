/**
 * An Office or OpenDocument file to PDF with headless LibreOffice, for a
 * workspace file's "Download as PDF", PowerPoint included. A deck does not go
 * through the preview's cached conversion (`../pptx-preview.ts`): that opens
 * the workspace file by its path a second after the path was checked, when an
 * agent may have swapped it for a link, and caches what it read under the
 * path (adversarial review, 2026-10-20).
 *
 * The converter never touches the workspace: the caller hands over the bytes
 * it read through the safe reader, and they are written into the run's own
 * work directory with a fixed name. That keeps LibreOffice's lock and backup
 * files out of the workspace (and out of the watcher's reloads), and a link
 * swapped in after the check has nothing left to point at.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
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

/** The PDF's bytes. Throws when LibreOffice fails, times out or writes no PDF. */
export async function convertOfficeToPdf(input: OfficePdfInput): Promise<Buffer> {
  const sourcePath = join(input.workDir, `document${input.extension}`);
  const outDir = join(input.workDir, "out");
  const profileDir = join(input.workDir, "lo-profile");
  await writeFile(sourcePath, input.source, { mode: 0o600 });
  await mkdir(outDir, { mode: 0o700 });
  await seedSofficeProfile(profileDir);
  await (input.runner ?? runSoffice)(
    input.sofficePath,
    sofficePdfArgs(pathToFileURL(profileDir).href, outDir, sourcePath),
    { timeoutMs: input.timeoutMs, cwd: input.workDir },
  );
  const pdf = await readFile(join(outDir, "document.pdf")).catch(() => null);
  if (!pdf || pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new Error("LibreOffice did not produce a PDF");
  }
  return pdf;
}
