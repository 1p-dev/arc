/**
 * Shared read and revocation operations for ordinary-agent paired-computer
 * unsandboxed harness consents (`ordinary-computer-consent.ts`).
 *
 * Used by both the operator RPC handlers (`agent.harnessComputerConsent.list` /
 * `.revoke` in `rpc.ts`) and the owner-only `harness_computer_consent` agent
 * tool so both surfaces apply identical target validation, renamed/removed
 * computer fallback, revocation, and live session termination.
 */

import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import {
  listOrdinaryHarnessComputerConsents,
  type OrdinaryHarnessComputerConsentEntry,
  revokeOrdinaryHarnessComputerConsent,
  revokeOrdinaryHarnessComputerConsentForComputer,
} from "./ordinary-computer-consent.js";

export type OrdinaryComputerConsentFilter = {
  agentId?: string;
  nodeId?: string;
  machine?: string;
};

export type OrdinaryComputerConsentOpsDeps = {
  readMachine?: (name: string) => MachineRecord | undefined;
  filePath?: string;
  endSessions?: (params: { agentId?: string; nodeId?: string; reason: string }) => Promise<number>;
};

export type RevokeOrdinaryComputerConsentResult =
  | {
      ok: true;
      agentId?: string;
      nodeId?: string;
      revoked: number;
      sessionsEnded: number;
    }
  | {
      ok: false;
      error: "invalid_params" | "machine_not_found" | "ambiguous_machine";
      message: string;
    };

async function defaultEndOrdinaryHarnessSessions(params: {
  agentId?: string;
  nodeId?: string;
  reason: string;
}): Promise<number> {
  const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
  return await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer(params);
}

/**
 * List recorded ordinary-agent paired-computer consents filtered by optional
 * `agentId`, immutable `nodeId`, and/or `machine` name. When `machine` is not
 * present in the current machines store (for example after a rename or removal),
 * falls back to matching stored consent entries' recorded `machine` label so
 * existing consents remain visible and revocable.
 */
export function listOrdinaryComputerConsents(
  filter: OrdinaryComputerConsentFilter = {},
  deps: Pick<OrdinaryComputerConsentOpsDeps, "readMachine" | "filePath"> = {},
): OrdinaryHarnessComputerConsentEntry[] {
  const rawAgentId = filter.agentId?.trim();
  if (rawAgentId && !isValidAgentId(rawAgentId)) {
    return [];
  }
  const agentId = rawAgentId ? normalizeAgentId(rawAgentId) : undefined;
  const nodeId = filter.nodeId?.trim() || undefined;
  const machine = filter.machine?.trim() || undefined;
  const lookupMachine = deps.readMachine ?? readMachine;

  if (nodeId && machine) {
    const found = lookupMachine(machine);
    if (found?.kind === "sidekick" && found.nodeId !== nodeId) {
      return [];
    }
    return listOrdinaryHarnessComputerConsents({ ...(agentId ? { agentId } : {}), nodeId }, deps.filePath);
  }

  if (!nodeId && machine) {
    const found = lookupMachine(machine);
    if (found?.kind === "sidekick") {
      return listOrdinaryHarnessComputerConsents(
        { ...(agentId ? { agentId } : {}), nodeId: found.nodeId },
        deps.filePath,
      );
    }
    return listOrdinaryHarnessComputerConsents(agentId ? { agentId } : undefined, deps.filePath).filter(
      (entry) => entry.machine === machine,
    );
  }

  return listOrdinaryHarnessComputerConsents(
    {
      ...(agentId ? { agentId } : {}),
      ...(nodeId ? { nodeId } : {}),
    },
    deps.filePath,
  );
}

/**
 * Withdraw stored ordinary-agent paired-computer consent for one `(agentId,
 * nodeId)` pair, for all paired computers of `agentId`, or for all ordinary
 * agents on one paired computer (`nodeId` or `machine`), and end any running
 * unsandboxed ordinary-agent harness sessions on that target.
 */
export async function revokeOrdinaryComputerConsent(
  params: OrdinaryComputerConsentFilter & { reason?: string },
  deps: OrdinaryComputerConsentOpsDeps = {},
): Promise<RevokeOrdinaryComputerConsentResult> {
  const rawAgentId = params.agentId?.trim();
  let nodeId = params.nodeId?.trim() || undefined;
  const machine = params.machine?.trim() || undefined;

  if (!rawAgentId && !nodeId && !machine) {
    return {
      ok: false,
      error: "invalid_params",
      message: "At least one of agentId, nodeId, or machine is required.",
    };
  }
  if (rawAgentId && !isValidAgentId(rawAgentId)) {
    return {
      ok: false,
      error: "invalid_params",
      message: "agentId must be a valid agent identifier.",
    };
  }
  const agentId = rawAgentId ? normalizeAgentId(rawAgentId) : undefined;
  const lookupMachine = deps.readMachine ?? readMachine;

  if (nodeId && machine) {
    const found = lookupMachine(machine);
    if (found?.kind === "sidekick" && found.nodeId !== nodeId) {
      return {
        ok: false,
        error: "invalid_params",
        message: `Paired computer "${machine}" does not match nodeId "${nodeId}".`,
      };
    }
  } else if (!nodeId && machine) {
    const found = lookupMachine(machine);
    if (found?.kind === "sidekick") {
      nodeId = found.nodeId;
    } else {
      const matchingNodeIds = [
        ...new Set(
          listOrdinaryHarnessComputerConsents(agentId ? { agentId } : undefined, deps.filePath)
            .filter((entry) => entry.machine === machine)
            .map((entry) => entry.nodeId),
        ),
      ];
      if (matchingNodeIds.length === 1) {
        nodeId = matchingNodeIds[0];
      } else if (matchingNodeIds.length > 1) {
        return {
          ok: false,
          error: "ambiguous_machine",
          message: `Multiple paired computers match "${machine}"; pass an exact nodeId from list.`,
        };
      } else {
        return {
          ok: false,
          error: "machine_not_found",
          message: `No paired computer named "${machine}" was found.`,
        };
      }
    }
  }

  const reason = params.reason?.trim() || "operator_revoked";
  const revoked = agentId
    ? revokeOrdinaryHarnessComputerConsent({
        agentId,
        ...(nodeId ? { nodeId } : {}),
        reason,
        ...(deps.filePath ? { filePath: deps.filePath } : {}),
      })
    : revokeOrdinaryHarnessComputerConsentForComputer({
        nodeId: nodeId!,
        reason,
        ...(deps.filePath ? { filePath: deps.filePath } : {}),
      });

  let sessionsEnded = 0;
  try {
    const endSessions = deps.endSessions ?? defaultEndOrdinaryHarnessSessions;
    sessionsEnded = await endSessions({
      ...(agentId ? { agentId } : {}),
      ...(nodeId ? { nodeId } : {}),
      reason: "ordinary-computer-consent-revoked",
    });
  } catch {
    // Best-effort: runtime authorization and warm-handle checks also fail closed.
  }

  return {
    ok: true,
    ...(agentId ? { agentId } : {}),
    ...(nodeId ? { nodeId } : {}),
    revoked,
    sessionsEnded,
  };
}
