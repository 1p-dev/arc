/**
 * The operator channel's configuration document: which channels the operator
 * wants to be reached on, and the per-urgency routing between them.
 *
 * It lives in the resolved state directory as `operator.json` and NOT in
 * `1p.json`: the root config schema is strict, and an unknown key there
 * crash-loops the runtime.
 *
 * Moved from the plugin in plugin-migration chunk 16
 * (`src/operator-channel-store.ts`); the bodies are the plugin's, and both
 * imports resolve to the module the seam behind them re-exports rather than to
 * a lookalike: `statePath`/`configHomePath` were the `player-one-paths` seam's names
 * for `playerOneStatePath`/`playerOneConfigHomePath` in the canon, and
 * `writeJsonFileAtomic` is chunk 11's `migrations/filesystem-migrations.ts`,
 * reached directly here because a runtime module must never import through a
 * plugin seam.
 */
import fs from "node:fs";
import path from "node:path";
import { playerOneConfigHomePath, playerOneStatePath } from "../../canon/paths.js";
import { writeJsonFileAtomic } from "../../migrations/filesystem-migrations.js";

export type OperatorChannelConfigDocument = {
  channels?: unknown;
  routing?: Record<string, string[]>;
};

export type OperatorChannelConfigPaths = {
  canonical: string;
  legacy: string;
};

export function resolveOperatorChannelConfigPaths(): OperatorChannelConfigPaths {
  return {
    canonical: playerOneStatePath("operator.json"),
    legacy: playerOneConfigHomePath("operator.json"),
  };
}

type ParsedDocument = { status: "valid"; document: OperatorChannelConfigDocument } | { status: "missing" | "invalid" };

function parseDocument(file: string): ParsedDocument {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.trim()) {
      return { status: "invalid" };
    }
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
  if (canonical.status === "valid") {
    return canonical.document;
  }

  const legacy = parseDocument(paths.legacy);
  if (legacy.status !== "valid") {
    return {};
  }
  if (canonical.status === "missing" && path.resolve(paths.canonical) !== path.resolve(paths.legacy)) {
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
  if (path.resolve(paths.canonical) !== path.resolve(paths.legacy) && fs.existsSync(paths.legacy)) {
    try {
      writeDocumentAtomic(paths.legacy, document);
    } catch (error) {
      console.warn(
        `[operator-config] canonical update succeeded but the rollback-compatible mirror failed: ${String(error)}`,
      );
    }
  }
}
