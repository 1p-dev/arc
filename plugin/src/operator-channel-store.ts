import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonFileAtomic } from "../shared/filesystem-migrations.mjs";
import { statePath } from "./openclaw-paths.js";

export type OperatorChannelConfigDocument = {
  channels?: unknown;
  routing?: Record<string, string[]>;
};

export type OperatorChannelConfigPaths = {
  canonical: string;
  legacy: string;
};

export function resolveOperatorChannelConfigPaths(): OperatorChannelConfigPaths {
  const homeDir = process.env.HOME?.trim() || os.homedir();
  return {
    canonical: statePath("operator.json"),
    legacy: path.join(homeDir, ".openclaw", "operator.json"),
  };
}

type ParsedDocument =
  | { status: "valid"; document: OperatorChannelConfigDocument }
  | { status: "missing" | "invalid" };

function parseDocument(file: string): ParsedDocument {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.trim()) return { status: "invalid" };
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { status: "valid", document: parsed as OperatorChannelConfigDocument }
      : { status: "invalid" };
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }
}

function writeDocumentAtomic(file: string, document: OperatorChannelConfigDocument): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    // Missing path: write the requested canonical or compatibility path.
  }
  writeJsonFileAtomic(target, document);
}

/**
 * Read the resolved state copy. If only the historical HOME copy is usable,
 * copy it atomically into state and continue from the legacy value even when
 * that recovery copy fails. The source is never removed.
 */
export function readOperatorChannelConfig(
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): OperatorChannelConfigDocument {
  const canonical = parseDocument(paths.canonical);
  if (canonical.status === "valid") return canonical.document;

  const legacy = parseDocument(paths.legacy);
  if (legacy.status !== "valid") return {};
  if (
    canonical.status === "missing" &&
    path.resolve(paths.canonical) !== path.resolve(paths.legacy)
  ) {
    try {
      writeDocumentAtomic(paths.canonical, legacy.document);
      console.info("[operator-config] recovered the historical config into the resolved state dir");
    } catch (error) {
      console.warn(
        `[operator-config] historical config remains in use because state recovery failed: ${String(error)}`,
      );
    }
  } else if (canonical.status === "invalid") {
    console.warn(
      "[operator-config] the resolved state config is invalid; using the historical copy without overwriting either file",
    );
  }
  return legacy.document;
}

/**
 * Persist the canonical state copy atomically. An existing historical HOME
 * copy is mirrored best-effort so rolling back to an older image does not lose
 * later operator-channel edits.
 */
export async function writeOperatorChannelConfig(
  document: OperatorChannelConfigDocument,
  paths: OperatorChannelConfigPaths = resolveOperatorChannelConfigPaths(),
): Promise<void> {
  writeDocumentAtomic(paths.canonical, document);
  if (
    path.resolve(paths.canonical) !== path.resolve(paths.legacy) &&
    fs.existsSync(paths.legacy)
  ) {
    try {
      writeDocumentAtomic(paths.legacy, document);
    } catch (error) {
      console.warn(
        `[operator-config] canonical update succeeded but the rollback-compatible mirror failed: ${String(error)}`,
      );
    }
  }
}
