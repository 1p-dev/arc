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
 *
 * ON A PAIRED COMPUTER (the row names a `sidekick` machine, which only the
 * operator sets): the target says which, and the client's transport selection
 * (lane B) reaches it, checks what its Sidekick can do and the reach, and
 * starts the session in the agent's home on that computer. The home stays this
 * installation's, where its instructions are read; it is no folder on that
 * computer. A start names no folder for it: links on that computer cannot be
 * followed from here, and a starter's choice of its root would give a
 * `folder` reach the whole computer, which is the operator's yes.
 */

import fs from "node:fs";
import path from "node:path";
import { placeFor } from "../../acp/harness-client/place/place-for.js";
import { harnessDefinition, type HarnessId, isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import { isSamePath, isWithin, playerOneWorkspaceDir, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { listMachines, readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { agentProfileRowKey } from "../agent-profiles/store.js";
import { readHarnessPoolValue } from "../routing/store.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import { type AgentHarnessRow, getAgentHarnessOrUnavailable, type UnavailableAgentHarness } from "./store.js";

/** Read Mode 2 default Sidekick machine ID directly from routing store without pulling gateway/config into config/io's graph. */
function readHarnessDefaultMachineId(harness: string): string | undefined {
  try {
    const raw = readHarnessPoolValue(harness);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const id = (raw as { defaultMachineId?: unknown }).defaultMachineId;
      if (typeof id === "string" && id.trim().length > 0 && id.trim().length <= 200) {
        return id.trim();
      }
    }
  } catch {
    // Best effort: fall back to undefined when routing store is unavailable.
  }
  return undefined;
}

/** The computer paired through Sidekick a harness agent runs on. */
export type HarnessAgentMachine = { name: string; nodeId: string };

export type HarnessAgentTarget = {
  agentId: string;
  harness: HarnessId;
  row: AgentHarnessRow;
  /** Its home: its workspace on this installation, where its instructions are. */
  home: string;
  /** Where this session starts on this installation: the home or a folder inside it. Not a folder on `machine`. */
  cwd: string;
  /** The paired computer it runs on, or null for this installation. */
  machine: HarnessAgentMachine | null;
};

export type HarnessAgentTargetResolution =
  | { kind: "none" }
  | { kind: "target"; target: HarnessAgentTarget }
  /** `unavailable`: its row names a harness this image no longer runs; it is still a harness agent, and nothing starts. */
  | { kind: "refused"; error: string; unavailable?: true };

/**
 * What an agent whose harness Arc no longer runs is told it cannot do, and what to do instead: a new agent on a harness
 * that is one.
 */
export function unavailableHarnessNotice(agentId: string, harness: string): string {
  const names = new Intl.ListFormat("en-GB", { type: "disjunction" }).format(
    CREATABLE_HARNESSES.map((id) => harnessDefinition(id).displayName),
  );
  return `${agentId} runs on ${JSON.stringify(harness)}, which Arc no longer runs as a coding harness, so nothing was started. Make a new agent on ${names} for this work; this one can be deleted on its page.`;
}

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
  getHarness?: (agentId: string) => AgentHarnessRow | UnavailableAgentHarness | undefined;
  readMachine?: (name: string) => MachineRecord | undefined;
}): HarnessAgentTargetResolution {
  const row = (params.getHarness ?? getAgentHarnessOrUnavailable)(params.agentId);
  if (!row) {
    return { kind: "none" };
  }
  if ("unavailable" in row) {
    return {
      kind: "refused",
      error: unavailableHarnessNotice(params.agentId, row.unavailable),
      unavailable: true,
    };
  }
  const place = placeFor({ row, readMachine: params.readMachine ?? readMachine });
  if (!place.ok) {
    return { kind: "refused", error: place.error };
  }
  let machine: HarnessAgentMachine | null =
    place.ref.kind === "sidekick" ? { name: place.ref.name, nodeId: place.ref.nodeId } : null;
  // Mode 2 (`machine-signed-in`, e.g. Antigravity): when an agent has no per-agent machine pinned,
  // honour the operator's explicit `defaultMachineId` from Admin > Harnesses (`harnesses.settings.set`).
  if (machine === null && isMachineSignedInHarness(row.harness)) {
    const defaultNodeId = (() => {
      try {
        return readHarnessDefaultMachineId(row.harness);
      } catch {
        return undefined;
      }
    })();
    if (defaultNodeId) {
      const matched = (() => {
        try {
          return listMachines().find(
            (candidate) => candidate.kind === "sidekick" && candidate.nodeId === defaultNodeId,
          );
        } catch {
          return undefined;
        }
      })();
      machine = { name: matched?.name ?? defaultNodeId, nodeId: defaultNodeId };
    }
  }
  if (machine !== null && params.folder?.trim()) {
    return {
      kind: "refused",
      error: `${params.agentId} runs on ${machine.name}, a computer paired through Sidekick, and a session there starts in its home on that computer: leave the folder out. Nothing was started.`,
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
  const cwd = resolveFolderInHome(home, homeReal, machine === null ? params.folder : undefined);
  if (!cwd.ok) {
    return { kind: "refused", error: cwd.error };
  }
  return { kind: "target", target: { agentId: row.agentId, harness: row.harness, row, home, cwd: cwd.path, machine } };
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
