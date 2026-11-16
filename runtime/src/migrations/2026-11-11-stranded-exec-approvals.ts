/**
 * Clear, once, the exec approvals that deleted agents left behind.
 *
 * WHY. exec-approvals.json keeps an agent's permission mode, its security and
 * ask settings and its always-allow list under its id, read by that id alone.
 * No delete wrote the file until the one removal took the entry
 * (`agents/agent-record/remove.ts`, 2026-11-11), so an instance that has
 * deleted agents still holds their entries, and the next agent of such an id
 * runs under its predecessor's mode, which can be `full`, with every command
 * it was always allowed. Deletes from here on leave none; this takes out the
 * ones already there (operator, 2026-11-11).
 *
 * WHAT IT REMOVES. The entry of an id that is certainly gone, by the rule the
 * clear of plugin-state.json uses (`certainly-gone-agents.ts`): not
 * registered, not the default agent, not a built-in or system agent, and with
 * no `agents/<id>/agent.json` on disk.
 *
 * WHAT IT DOES NOT. Any entry of a registered agent. The file's defaults, the
 * site's mode among them, and its socket. The `*` entry every agent reads, and
 * `main` and `default`, the entry read when no agent is named. The file is
 * written back as it was read but for the entries removed, not normalised.
 *
 * AN ENTRY SET BEFORE ITS AGENT IS ADDED. The CLI writes an entry for any id,
 * registered or not (`approvals allowlist add --agent <id>`, `approvals set`),
 * so an operator can set an agent's approvals before adding it. An agent
 * created at boot keeps such an entry: this runs before hooks, RPCs and tools
 * exist, so nothing in the gateway is creating one; the default agent and the
 * built-in and system agents, which core provisioning registers after this,
 * are kept whether registered or not; and the agent.json the CLI's
 * `agents add` writes in another process is looked for as each entry is
 * cleared. An entry set for an agent added only after the boot that ran this
 * cannot be told from a deleted agent's, and goes with them: the log line
 * names every id it took, so such a setting can be made again.
 *
 * WHEN IT WAITS. While exec-approvals.json is there and cannot be read or
 * parsed, or is not version 1, and, when it holds an agent's entry, while the
 * registrations cannot be read or read as no agent at all. Each is a
 * `deferral`: nothing is written, no marker, and the next boot asks again.
 *
 * ONE synchronous write of the file through its owner
 * (`infra/exec-approvals.ts`), inside the runner's transaction, so the marker
 * stands only when the write landed. It is safe to run again. The file takes
 * no lock, so a CLI write in the same instant can undo the clear or be undone
 * by it; an entry put back that way goes with a later delete of the id.
 */

import {
  ExecApprovalsUnreadableError,
  forgetExecApprovalsAgentsWhere,
  listExecApprovalsAgentIds,
} from "../infra/exec-approvals.js";
import { isCertainlyGoneAgent, type KeptAgentsDeps, readKeptAgents } from "./certainly-gone-agents.js";
import type { PlayerOneMigration } from "./types.js";

export const STRANDED_EXEC_APPROVALS_ID = "2026-11-11-stranded-exec-approvals";

/** The stable name of the line that says which entries went. */
export const STRANDED_EXEC_APPROVALS_CLEARED_EVENT = "exec_approvals_stranded_entries_cleared";

/** The ids with an entry whose agent is certainly gone, or why that cannot be said on this boot. */
function strandedAgentIds(deps: KeptAgentsDeps): { stranded: string[] } | { wait: string } {
  let named: string[];
  try {
    named = listExecApprovalsAgentIds();
  } catch (error) {
    if (error instanceof ExecApprovalsUnreadableError) {
      return { wait: error.message };
    }
    throw error;
  }
  if (named.length === 0) {
    return { stranded: [] };
  }
  const kept = readKeptAgents(deps);
  return "wait" in kept ? kept : { stranded: named.filter((agentId) => isCertainlyGoneAgent(agentId, kept)) };
}

export function createStrandedExecApprovalsMigration(deps: KeptAgentsDeps = {}): PlayerOneMigration {
  return {
    id: STRANDED_EXEC_APPROVALS_ID,
    introducedIn: "4.0.25",
    kind: "boot-once",
    run: ({ log }) => {
      const kept = readKeptAgents(deps);
      if ("wait" in kept) {
        // `deferral` answered before this; a registry that went unreadable in
        // between is the next boot's to try, with no marker written.
        throw new Error(`not run: ${kept.wait}`);
      }
      const forgotten = forgetExecApprovalsAgentsWhere((agentId) => isCertainlyGoneAgent(agentId, kept));
      const modes = forgotten.filter((entry) => entry.hadMode).length;
      const commands = forgotten.reduce((sum, entry) => sum + entry.commands, 0);
      log.info(
        `evt=${STRANDED_EXEC_APPROVALS_CLEARED_EVENT} entries=${forgotten.length} modes=${modes} commands=${commands} ` +
          `agents=${forgotten.map((entry) => entry.agentId).join(",")}: ` +
          "exec approvals of deleted agents left the file; its defaults and the shared entries were not touched",
      );
    },
    verify: () => {
      const found = strandedAgentIds(deps);
      return "stranded" in found && found.stranded.length === 0;
    },
    deferral: () => {
      const found = strandedAgentIds(deps);
      return "wait" in found ? found.wait : undefined;
    },
  };
}

export const migration: PlayerOneMigration = createStrandedExecApprovalsMigration();
