import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_SKILLS_DIRNAME, playerOneBundledContentDirCandidates } from "../../canon/bundled-content-dir.js";
import { resolvePlayerOnePackageRootSync } from "../../infra/player-one-root.js";

function looksLikeSkillsDir(dir: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".md")) {
        return true;
      }
      if (entry.isDirectory()) {
        if (fs.existsSync(path.join(fullPath, "SKILL.md"))) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export type BundledSkillsResolveOptions = {
  argv1?: string;
  moduleUrl?: string;
  cwd?: string;
  execPath?: string;
};

export function resolveBundledSkillsDir(opts: BundledSkillsResolveOptions = {}): string | undefined {
  const override = process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR?.trim();
  if (override) {
    return override;
  }

  // bun --compile: ship a sibling `skills/` next to the executable.
  try {
    const execPath = opts.execPath ?? process.execPath;
    const execDir = path.dirname(execPath);
    const sibling = path.join(execDir, BUNDLED_SKILLS_DIRNAME);
    if (fs.existsSync(sibling)) {
      return sibling;
    }
  } catch {
    // ignore
  }

  // npm/dev: resolve the shipped tree relative to this module.
  try {
    const moduleUrl = opts.moduleUrl ?? import.meta.url;
    const moduleDir = path.dirname(fileURLToPath(moduleUrl));
    const argv1 = opts.argv1 ?? process.argv[1];
    const cwd = opts.cwd ?? process.cwd();
    const packageRoot = resolvePlayerOnePackageRootSync({
      argv1,
      moduleUrl,
      cwd,
    });
    if (packageRoot) {
      // `<packageRoot>/assets/skills`, which is where the runtime has shipped
      // its content since ruling R4 and where the image, a bare-metal install
      // and a source checkout all put it. Taken from the canon module rather
      // than rebuilt here, so the layout has one owner. Without this rung the
      // resolver missed on every container -- `<packageRoot>/skills` is
      // `/app/skills`, which no build creates -- and each boot logged
      // "Bundled skills directory could not be resolved" while
      // `/app/assets/skills` sat beside the code (#751).
      for (const candidate of playerOneBundledContentDirCandidates(packageRoot, BUNDLED_SKILLS_DIRNAME)) {
        if (looksLikeSkillsDir(candidate)) {
          return candidate;
        }
      }
      // npm/dev's older flattened layout, kept: a package that ships `skills/`
      // at its root still resolves.
      const candidate = path.join(packageRoot, BUNDLED_SKILLS_DIRNAME);
      if (looksLikeSkillsDir(candidate)) {
        return candidate;
      }
    }
    let current = moduleDir;
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = path.join(current, BUNDLED_SKILLS_DIRNAME);
      if (looksLikeSkillsDir(candidate)) {
        return candidate;
      }
      const next = path.dirname(current);
      if (next === current) {
        break;
      }
      current = next;
    }
  } catch {
    // ignore
  }

  return undefined;
}
