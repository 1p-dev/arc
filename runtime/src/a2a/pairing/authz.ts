/**
 * Who may drive a pairing.
 *
 * One rule, in one place, applied by every pairing operation. `docs/access.md`
 * is explicit that agents may prepare, list and manage connections under local
 * authority but cannot perform the human confirmation, and that codes and
 * credentials reach the person through authenticated UI calls rather than
 * through a transcript. Both halves of that are enforced here rather than at
 * each call site, because the call site that forgets is the one that matters.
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
  /** The caller is an agent and the operation is one only a person may do. */
  | { ok: false; reason: "human_confirmation_required" }
  /** A person, but without the scope. */
  | { ok: false; reason: "missing_scope"; scope: string };

export type A2aPairingAuthz = { ok: true } | A2aPairingAuthzFailure;

/**
 * Operations an agent may perform on its operator's behalf: listing, inspecting,
 * publishing, starting a request, revoking. It is still the operator's
 * instance, and an agent acting here can do nothing a person could not undo.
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
 * Operations only a person may perform: reading a pairing code, and confirming
 * one. A tool that reaches either has defeated the whole point of the code,
 * which exists so that a human on one instance and a human on the other agree
 * out of band. Refused for an agent caller whatever scopes its session holds.
 */
export function authorizeA2aPairingConfirmation(caller: A2aPairingCaller): A2aPairingAuthz {
  if (caller.kind === "agent") {
    return { ok: false, reason: "human_confirmation_required" };
  }
  return authorizeA2aPairingManagement(caller);
}
