/**
 * Where a harness agent's session starts, and on what (plan `harness-agents`,
 * decisions 2 and 4): its harness is the one its row names, never the
 * starter's choice, and its folder is its home or a folder inside it. One
 * resolution for every door that starts one: a person opening a chat
 * (`open-chat.ts`), a `teammate` start naming the agent
 * (`team-chat/start-harness.ts`) and the ACP spawn they share
 * (`agents/acp-spawn.ts`).
 *
 * The folder is given relative to the home (`app`, `repos/site`) or as an
 * absolute path inside it. It must stay inside the home once links are
 * followed: the home is agent-writable, so a folder in it may be a link, and
 * a link out of the home is refused, as a `..` is. A folder that does not
 * exist yet is made by the spawn, as any harness folder is
 * (`acp-spawn-cwd.ts`), and only under a parent that is proved inside.
 */

import fs from "node:fs";
import path from "node:path";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { isSamePath, isWithin, playerOneWorkspaceDir, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { agentProfileRowKey } from "../agent-profiles/store.js";
import { type AgentHarnessRow, getAgentHarness } from "./store.js";

export type HarnessAgentTarget = {
  agentId: string;
  harness: HarnessId;
  row: AgentHarnessRow;
  /** Its home: its workspace. */
  home: string;
  /** Where this session starts: the home or a folder inside it. */
  cwd: string;
};

export type HarnessAgentTargetResolution =
  | { kind: "none" }
  | { kind: "target"; target: HarnessAgentTarget }
  | { kind: "refused"; error: string };

/** A harness agent's home: its workspace, through the one path resolver. */
export function harnessAgentHome(agentId: string): string {
  return playerOneWorkspaceDir(agentProfileRowKey(agentId));
}

/**
 * Containment by the canon's comparison, lexically: the real paths are already
 * in hand where links matter, and a lexical `..` must never be forgiven by the
 * filesystem.
 */
const LEXICAL = { realpath: false } as const;

/** The longest folder name a start may give, as a path. */
const MAX_FOLDER_LENGTH = 512;

/**
 * The agent's harness and the folder this start begins in, `none` for an
 * agent that is no harness agent, or a refusal saying what to give instead.
 * `getHarness` is the store's reader, given so a caller that already read the
 * row does not read it twice.
 */
export function resolveHarnessAgentTarget(params: {
  agentId: string;
  folder?: string;
  getHarness?: (agentId: string) => AgentHarnessRow | undefined;
}): HarnessAgentTargetResolution {
  const row = (params.getHarness ?? getAgentHarness)(params.agentId);
  if (!row) {
    return { kind: "none" };
  }
  const name = harnessDefinition(row.harness).displayName;
  if (row.machine !== null) {
    return {
      kind: "refused",
      error: `${params.agentId} runs ${name} on the machine ${row.machine}, and harness agents on other machines cannot be started yet. Nothing was started.`,
    };
  }
  const home = harnessAgentHome(params.agentId);
  const homeReal = provenHomeReal(home);
  if (!homeReal) {
    return {
      kind: "refused",
      error: `${params.agentId}'s home, ${home}, is not a folder of its own in the workspaces folder, so nothing is started in it.`,
    };
  }
  const cwd = resolveFolderInHome(home, homeReal, params.folder);
  if (!cwd.ok) {
    return { kind: "refused", error: cwd.error };
  }
  return { kind: "target", target: { agentId: row.agentId, harness: row.harness, row, home, cwd: cwd.path } };
}

/**
 * The home's real path, made first when it is missing (a home removed by
 * hand), or null when it is not where a home is: a link swapped in for it,
 * to anywhere, is refused.
 */
function provenHomeReal(home: string): string | null {
  try {
    fs.mkdirSync(home, { recursive: true });
    const rootReal = fs.realpathSync(resolvePlayerOneWorkspacesDir());
    const real = fs.realpathSync(home);
    return isSamePath(path.dirname(real), rootReal, LEXICAL) && fs.lstatSync(home).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function resolveFolderInHome(
  home: string,
  homeReal: string,
  folder: string | undefined,
): { ok: true; path: string } | { ok: false; error: string } {
  const outside = {
    ok: false as const,
    error: `The folder must be inside the agent's home, ${home}: give a folder relative to it, such as the repository you cloned there. Nothing was started.`,
  };
  const raw = folder?.trim() ?? "";
  if (!raw) {
    return { ok: true, path: home };
  }
  if (raw.length > MAX_FOLDER_LENGTH || raw.includes("\0") || raw.includes("\\")) {
    return outside;
  }
  const candidate = path.resolve(home, raw);
  if (!isWithin(home, candidate, LEXICAL)) {
    return outside;
  }
  // Links followed: the deepest part of the path that exists must still be inside the home.
  let probe = candidate;
  while (!fs.existsSync(probe) && probe !== path.dirname(probe) && isWithin(home, probe, LEXICAL)) {
    probe = path.dirname(probe);
  }
  const probeReal = realOrNull(probe);
  if (probeReal === null || !isWithin(homeReal, probeReal, LEXICAL)) {
    return outside;
  }
  return { ok: true, path: candidate };
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}
