/**
 * Atomic write of a NON-live legacy config copy.
 *
 * The live config has exactly one writer, the transaction behind
 * `writeConfigFile` (lease, CAS, validation, agent-file staging, backup ring,
 * runtime refresh). This helper exists only for onboarding's best-effort
 * `clawdbot.json` / secondary-state copies, which the runtime never serves on
 * a Player One host, and it refuses the live config and every symlink or hard-link
 * alias of it before creating a temp file. Retiring the legacy copies
 * altogether is an input-compatibility question for the normalizer table
 * (.local/plugin-migration/R2-migrations, section 6), not a move.
 */

import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { uniqueTempPath } from "../infra/atomic-write.js";

function canonicalTargetPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    let parent = path.dirname(filePath);
    try {
      parent = fs.realpathSync(parent);
    } catch {
      parent = path.resolve(parent);
    }
    return path.join(parent, path.basename(filePath));
  }
}

function pathsAlias(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    if (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino) {
      return true;
    }
  } catch {
    // One or both files may not exist yet; compare their canonical targets.
  }
  return canonicalTargetPath(left) === canonicalTargetPath(right);
}

export function writeLegacyConfigCopySync(configPath: string, config: unknown): void {
  const canonicalPath = resolvePlayerOneConfigPath();
  if (pathsAlias(configPath, canonicalPath)) {
    throw new Error("legacy config writer refused the canonical live config target");
  }

  const target = canonicalTargetPath(configPath);
  const tmp = uniqueTempPath(target);
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup; never fall back to a truncating in-place copy.
    }
    throw error;
  }
}
