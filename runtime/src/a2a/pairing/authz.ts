/**
 * Who may drive a pairing.
 *
 * One rule, in one place, applied by every pairing operation. An agent may run
 * the whole of a pairing under local authority EXCEPT entering the code: that
 * is the owner's person, on the owner's Connections page, and it is the one
 * manual step the operator's ruling of 2026-09-21 keeps ("the only thing they
 * cant do is enter the code"). The rule is enforced here rather than at each
 * call site, because the call site that forgets is the one that matters.
 *
 * The scope check is `roleScopesAllow` from `../../shared/operator-scope-compat.ts`,
 * the same function `device.pair.approve` reaches through, asked for the same
 * scope the gateway classifies this family under: `operator.pairing`, or
 * `operator.admin`, which subsumes it. Nothing new is invented for A2A.
 *
 * `caller` is the second half and the sharper one. A gateway connection driven
 * by a person is `human`; a model-driven tool call is `agent`. The scope alone
 * does not separate them, because a tool runs on the session's own authority
 * and a session an operator drove carries operator scopes -- that is exactly
 * the trap `dev-skills/system-entry-turns` records for system-entry turns, and
 * it would hand an agent the approval if scope were the only gate.
 */

import { PAIRING_SCOPE } from "../../gateway/method-scopes.js";
import { getProject, listProjectsForEntity } from "../../projects/store.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";

/**
 * The scope every pairing mutation needs, and it is the FAMILY's scope.
 *
 * It was `operator.write` while the gateway classified all fourteen `a2a.*`
 * methods under `PAIRING_SCOPE` (`gateway/method-scopes.ts`), so a connection
 * needed both -- and a least-privilege operator token built by the runtime's
 * own helper, `resolveLeastPrivilegeOperatorScopesForMethod("a2a.pair.code")`,
 * holds exactly `operator.pairing` and was refused by this module. The browser
 * holds every scope, which is why nobody hit it. Measured by the independent
 * review of chunks B and C; the two answers are now one, and it is the one the
 * family is classified under, beside `device.pair.*`.
 */
export const A2A_PAIRING_SCOPE = PAIRING_SCOPE;

export type A2aPairingCaller =
  /** An authenticated gateway connection a person is driving: the UI. */
  | { kind: "human"; role: string; scopes: readonly string[] }
  /** A model-driven tool call, running on its session's authority. */
  | { kind: "agent"; agentId?: string };

export type A2aPairingAuthzFailure =
  /** The caller is an agent and the operation is entering a code. */
  | { ok: false; reason: "human_confirmation_required" }
  /** A person, but without the scope. */
  | { ok: false; reason: "missing_scope"; scope: string };

export type A2aPairingAuthz = { ok: true } | A2aPairingAuthzFailure;

/**
 * Operations an agent may perform on its operator's behalf: listing, inspecting,
 * publishing, starting a request, showing the code for a request this instance
 * made, finishing the import, revoking. It is still the operator's instance,
 * and an agent acting here can do nothing a person could not undo.
 */
export function authorizeA2aPairingManagement(caller: A2aPairingCaller): A2aPairingAuthz {
  if (caller.kind === "agent") {
    return { ok: true };
  }
  return roleScopesAllow({ role: caller.role, requestedScopes: [A2A_PAIRING_SCOPE], allowedScopes: caller.scopes })
    ? { ok: true }
    : { ok: false, reason: "missing_scope", scope: A2A_PAIRING_SCOPE };
}

/**
 * The operation only a person may perform: ENTERING a pairing code, which is
 * what admits another instance to an agent here. A tool that reaches it has
 * defeated the whole point of the code, which exists so that the person who
 * owns the agent decides who gets in. Refused for an agent caller whatever
 * scopes its session holds. `incoming.ts` holds its callers in the pairing
 * half: approving, and turning a request down, which is as final. Reading a
 * code and finishing an import are management (`outgoing.ts`), and
 * `contract.ts` records what that ruling gave up for a day and how pairing
 * wire 4 gave it back.
 */
export function authorizeA2aPairingConfirmation(caller: A2aPairingCaller): A2aPairingAuthz {
  if (caller.kind === "agent") {
    return { ok: false, reason: "human_confirmation_required" };
  }
  return authorizeA2aPairingManagement(caller);
}

/**
 * Whether this caller may file something of this instance's into a project: a
 * publication's conversations (`publish.ts`) or an imported agent
 * (`outgoing.ts`).
 *
 * THE PROJECT HAS TO EXIST, and a project this instance does not have is
 * refused rather than stored: filed into nothing, the thing would surface with
 * no home and the error would arrive a section later.
 *
 * AND AN AGENT HAS TO BELONG TO IT. Management authority is granted to an agent
 * unconditionally, so without this an agent could file into ANY project on the
 * instance. The check is the one the rest of the runtime uses for an agent's
 * projects, `listProjectsForEntity("agent", id)`, rather than a second rule
 * invented here, and an agent caller this instance cannot name is refused: it
 * has no memberships to check. A person holding the pairing scope may use any
 * project, because membership is a rule about what an AGENT may reach on its
 * operator's behalf, not a rule about the operator.
 */
export function mayFileIntoA2aProject(caller: A2aPairingCaller, projectId: string): boolean {
  if (!getProject(projectId)) {
    return false;
  }
  if (caller.kind !== "agent") {
    return true;
  }
  return (
    caller.agentId !== undefined &&
    listProjectsForEntity("agent", caller.agentId).some((project) => project.id === projectId)
  );
}
