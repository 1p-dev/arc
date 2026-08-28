import * as fs from "node:fs";
import * as path from "node:path";
import { uniqueTempPath } from "openclaw/plugin-sdk/easy-infra";
import { getConfigPath } from "openclaw/plugin-sdk/easy-paths";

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

/**
 * Atomically persist a non-live legacy config copy.
 *
 * The canonical gateway config must use mutateConfigFile so its source graph,
 * agent files, runtime snapshot, and concurrent writers remain one transaction.
 * This synchronous helper exists only for onboarding's three best-effort
 * clawdbot.json / secondary-state copies. It rejects the live config and every
 * symlink or hard-link alias of it before creating a temp file.
 */
export function writeConfigAtomicSync(configPath: string, config: unknown): void {
  const canonicalPath = getConfigPath();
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
