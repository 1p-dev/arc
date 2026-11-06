/**
 * A sandboxed agent's admin rights: a narrow sudoers rule that lets it run the
 * sandbox-agent tool to manage other sandboxes (`sandbox-agent admin enable`).
 *
 * That is a permission, so it is granted or withdrawn only when the operator
 * approves a permission request (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9), never by an agent directly; the
 * `admin` flag on agent_create is refused for the same reason.
 */

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

export type RunSudo = (args: string[]) => Promise<unknown>;

const runSudo: RunSudo = async (args) => await execFile("sudo", args, { timeout: 30_000 });

export async function setSandboxAdminRights(agentId: string, enabled: boolean, run: RunSudo = runSudo): Promise<void> {
  try {
    await run(["-n", SANDBOX_AGENT_CLI, "admin", enabled ? "enable" : "disable", agentId]);
  } catch (error) {
    const detail = (error as { stderr?: unknown }).stderr;
    const reason = typeof detail === "string" && detail.trim() ? detail.trim() : String(error);
    throw new Error(`Could not ${enabled ? "give" : "take away"} ${agentId}'s admin rights: ${reason}`, {
      cause: error,
    });
  }
}
