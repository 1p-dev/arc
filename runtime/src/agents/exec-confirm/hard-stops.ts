import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isWithin, resolvePlayerOneConfigHome, resolvePlayerOneStateDir } from "../../canon/paths.js";
import { AgentProtectedPathError, keptAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { resolvePlayerOnePackageRoot } from "../../infra/player-one-root.js";
import { globMatchesPath } from "./glob.js";
import { isInsideAny, type TargetFacts } from "./target-facts.js";

/**
 * The targets no confirmation unlocks (operator ruling 2026-10-20): the
 * filesystem root, any user's home folder itself, Player One's state
 * directory and config home, Player One's own installation and its packages
 * (security review, 2026-10-20), the protected paths the file tools refuse
 * (`infra/agent-protected-path.ts`), and a target inside the agent's workspace
 * that a symlink carries out of it. A target is stopped when it IS one of these
 * places or holds one, read from the path as written and from what the delete
 * would really remove.
 */

export type HardStopAnchor = {
  /** The place, as resolved. */
  path: string;
  /** The same place through the filesystem, when that differs. */
  real?: string;
  /** In the refusal: "Player One's state directory". */
  label: string;
};

/** The folders conventionally holding users' homes; a folder directly inside one is somebody's home. */
const HOME_PARENTS = ["/home", "/Users"];
const MAX_PASSWD_BYTES = 1024 * 1024;

/** Every home folder the account database names, skipping the placeholders that mean "none". */
export function parsePasswdHomes(text: string): string[] {
  const homes = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) {
      continue;
    }
    const home = line.split(":")[5]?.trim();
    if (home && path.isAbsolute(home) && !/^\/(?:nonexistent|dev\/null)(?:\/|$)/u.test(home)) {
      homes.add(path.resolve(home));
    }
  }
  return [...homes];
}

async function readPasswdHomes(): Promise<string[]> {
  if (process.platform === "win32") {
    return [];
  }
  try {
    const stat = await fs.stat("/etc/passwd");
    if (stat.size > MAX_PASSWD_BYTES) {
      return [];
    }
    return parsePasswdHomes(await fs.readFile("/etc/passwd", "utf8"));
  } catch {
    return [];
  }
}

let installRoot: Promise<string | null> | undefined;

/** The folder the running runtime is installed in (`/app` in the image), found once. */
function runtimeInstallRoot(): Promise<string | null> {
  installRoot ??= resolvePlayerOnePackageRoot({ moduleUrl: import.meta.url }).catch(() => null);
  return installRoot;
}

async function withReal(anchor: { path: string; label: string }): Promise<HardStopAnchor> {
  const real = await fs.realpath(anchor.path).catch(() => undefined);
  return real && real !== anchor.path ? { ...anchor, real } : anchor;
}

/** The places this host must never lose, each with its name for the refusal. */
export async function resolveHardStopAnchors(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
  install: () => Promise<string | null> = runtimeInstallRoot,
): Promise<HardStopAnchor[]> {
  const listed: Array<{ path: string; label: string }> = [{ path: "/", label: "the filesystem root" }];
  const homes = new Set<string>([homedir(), env.HOME ?? "", "/root", ...(await readPasswdHomes())]);
  for (const home of homes) {
    if (home && path.isAbsolute(home) && home !== "/") {
      listed.push({ path: path.resolve(home), label: "a user's home folder" });
    }
  }
  for (const parent of HOME_PARENTS) {
    listed.push({ path: parent, label: "the folder that holds users' homes" });
  }
  listed.push({ path: resolvePlayerOneStateDir(env), label: "Player One's state directory" });
  listed.push({ path: resolvePlayerOneConfigHome(env, homedir), label: "Player One's config home" });
  const installed = await install();
  if (installed) {
    listed.push({ path: installed, label: "Player One's own installation" });
    listed.push({ path: path.join(installed, "node_modules"), label: "Player One's installed packages" });
  }
  return await Promise.all(listed.map(withReal));
}

function anchorForms(anchor: HardStopAnchor): string[] {
  return anchor.real ? [anchor.path, anchor.real] : [anchor.path];
}

/** The anchor a delete of `target` would take with it: the target is the anchor or holds it. */
export function anchorRemovedBy(target: string, anchors: readonly HardStopAnchor[]): HardStopAnchor | null {
  if (HOME_PARENTS.includes(path.dirname(target)) && target !== path.dirname(target)) {
    return { path: target, label: "a user's home folder" };
  }
  return (
    anchors.find((anchor) => anchorForms(anchor).some((form) => isWithin(target, form, { realpath: false }))) ?? null
  );
}

/**
 * The anchor a pattern could match, or match a folder holding it, whatever is
 * on disk today, with the path it would match.
 */
export function anchorReachedByPattern(
  pattern: string,
  anchors: readonly HardStopAnchor[],
): { anchor: HardStopAnchor; matched: string } | null {
  for (const anchor of anchors) {
    for (const form of anchorForms(anchor)) {
      for (let current = form; ; current = path.dirname(current)) {
        if (globMatchesPath(pattern, current)) {
          return { anchor, matched: current };
        }
        if (current === path.dirname(current)) {
          break;
        }
      }
    }
  }
  // `/home/*` and its kind: any name it matches there is somebody's home.
  const parent = HOME_PARENTS.find(
    (home) => globMatchesPath(pattern, `${home}/x`) || globMatchesPath(pattern, `${home}/.x`),
  );
  return parent ? { anchor: { path: `${parent}/...`, label: "a user's home folder" }, matched: `${parent}/...` } : null;
}

/** A target named inside the workspace whose delete lands outside it, through a link. */
export function leavesWorkspaceThroughLink(facts: TargetFacts, workspaceRoots: readonly string[]): boolean {
  return isInsideAny(workspaceRoots, facts.path) && !isInsideAny(workspaceRoots, facts.removes);
}

/** Why the protected-path policy refuses deleting `target`, or null when it does not. */
export async function protectedPathRefusal(target: string): Promise<string | null> {
  try {
    await keptAgentProtectedPathPolicy().assertFolderHoldsNoProtectedPath(
      { path: target, operation: "delete" },
      { allowHardlinks: true },
    );
    return null;
  } catch (error) {
    if (error instanceof AgentProtectedPathError) {
      return error.message;
    }
    // A check that cannot run fails closed: this is a delete.
    return `it could not be checked against the protected paths (${String(error)})`;
  }
}
