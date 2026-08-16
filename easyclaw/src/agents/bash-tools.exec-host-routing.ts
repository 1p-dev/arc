// Actionable host refusals for exec, including the contradictory-config case (#386).
//
// Background. Two independent settings decide where an exec command runs, and
// nothing reconciles them:
//
//   - `tools.exec.host` (config) fixes the permitted host. Requesting any other
//     host is refused, because the configured host IS the policy.
//   - the sandbox runtime is resolved per session. `agents.defaults.sandbox.mode`
//     of "non-main" deliberately leaves the MAIN session unsandboxed, and "off"
//     leaves every session unsandboxed. See sandbox/runtime-status.ts.
//
// Set `tools.exec.host: "sandbox"` globally on an instance whose sandbox mode
// does not cover a given session and that session has NO reachable host: the
// sandbox host has no runtime, and the gateway host is refused by policy. Both
// refusals were correct in isolation and neither named the other, so each one's
// stated remedy was the other one's trigger:
//
//   exec                 -> "sandbox runtime is unavailable ... set tools.exec.host to gateway"
//   exec host=gateway    -> "exec host not allowed ... configure tools.exec.host=sandbox"
//
// That closed loop stalled a real job (issue #386, split from #371; instance
// tenant.example.com, v0.3.142). The coordinator could not tell the dead end from a
// transient failure, so it retried the job three times and it was cancelled to
// stop the credit burn. An agent cannot resolve either condition -- both
// remedies are config changes it has no authority to make.
//
// The `configure tools.exec.host=<configuredHost>` half was also plainly wrong:
// to allow a requested host you must configure THAT host, not the one already
// configured. It told the caller to set the value that was already failing.
//
// So this module owns exec's host routing as one pure function (context in,
// decision out), following plugin/src/tools/task-plan-routing.ts and the rule
// that fix drew out: a refusal an agent drives is a routing decision, not an
// error message. Every refusal names a next action, and the contradiction is
// its own named condition so the caller escalates instead of retrying.
//
// This routes; it does not permit. No refusal here became an allow, and a
// deliberately configured isolation boundary is never silently downgraded.

import type { ExecHost } from "../infra/exec-approvals.js";

export type ExecHostRefusalCode =
  /** A host was requested that the configured policy does not permit. */
  | "host_not_allowed"
  /** host=sandbox was asked for, but this session has no sandbox runtime. */
  | "sandbox_runtime_unavailable"
  /** #386: sandbox is the configured policy AND has no runtime, so nothing is reachable. */
  | "no_execution_route";

export interface ExecHostRefusal {
  code: ExecHostRefusalCode;
  /** Human-readable refusal that always names the way out. */
  message: string;
  /**
   * What the caller should do next. Machine-readable so a coordinator can route
   * without parsing prose -- in particular, `escalate_to_operator` marks a
   * condition that retrying can never clear.
   */
  nextAction: "use_configured_host" | "escalate_to_operator";
  requestedHost?: ExecHost;
  configuredHost: ExecHost;
}

export type ExecHostRoutingDecision =
  | {
      kind: "run";
      host: ExecHost;
      /**
       * Set when the implicit sandbox default found no runtime, so the decision
       * resolved to the gateway host instead. The command still runs, and it now
       * runs under the gateway host's own boundaries (#389); the warning records
       * that the intended sandbox never applied.
       */
      warning?: string;
    }
  | { kind: "refuse"; refusal: ExecHostRefusal };

export interface ExecHostRoutingParams {
  /** Host named on the call, if any. */
  requestedHost?: ExecHost;
  /** Host the policy resolves to, after applying the implicit default. */
  configuredHost: ExecHost;
  /**
   * Whether `configuredHost` came from config (`tools.exec.host` or an agent
   * override) rather than the implicit default. Only an EXPLICIT sandbox host is
   * a policy statement, and only then is an absent runtime a contradiction
   * rather than a default that never applied.
   */
  configuredHostIsExplicit: boolean;
  /** Whether a sandbox runtime resolved for this session. */
  sandboxRuntimeAvailable: boolean;
}

/**
 * The operator-side ways out of the #386 contradiction. Listed on the refusal
 * because the agent cannot apply any of them -- they exist so the escalation
 * carries something the operator can act on directly.
 */
const OPERATOR_FIX_KEYS = [
  'agents.defaults.sandbox.mode: "all" -- give this session a sandbox runtime',
  'tools.exec.host: "gateway" or "node" -- allow execution outside the sandbox',
  "agents.list[].tools.exec.host -- per-agent override for this agent",
];

function noExecutionRoute(params: {
  requestedHost?: ExecHost;
  configuredHost: ExecHost;
}): ExecHostRefusal {
  return {
    code: "no_execution_route",
    // Keeps the two long-standing phrases ("exec host=sandbox is configured",
    // "sandbox runtime is unavailable") so existing callers and tests still
    // recognise the condition; everything after them is the new routing.
    message: [
      "exec host=sandbox is configured, but the sandbox runtime is unavailable for this session, " +
        'and host="gateway" is refused by that same policy -- this session has no supported execution route.',
      "This is a configuration contradiction, not a transient failure. Retrying cannot succeed: " +
        "report it to the operator and continue without the command.",
      "Operator fix (any one):",
      ...OPERATOR_FIX_KEYS.map((key) => `- ${key}`),
      // Stable token so a coordinator (or a log scraper) can route on the
      // condition without parsing the prose around it.
      "nextAction: escalate_to_operator",
    ].join("\n"),
    nextAction: "escalate_to_operator",
    requestedHost: params.requestedHost,
    configuredHost: params.configuredHost,
  };
}

/**
 * Decide where an exec call runs, or why it cannot run.
 *
 * Order matters. The contradiction is checked FIRST, because it is reachable by
 * every shape of call -- with no host, with host=sandbox, or with host=gateway --
 * and each of those would otherwise surface as a different generic refusal that
 * hides the single underlying cause.
 *
 * Elevated calls never reach here: they force the gateway host by design, which
 * is a genuine route and the one escape from the contradiction when the instance
 * allows it.
 */
export function resolveExecHostRouting(params: ExecHostRoutingParams): ExecHostRoutingDecision {
  const { requestedHost, configuredHost, configuredHostIsExplicit, sandboxRuntimeAvailable } =
    params;

  if (configuredHost === "sandbox" && configuredHostIsExplicit && !sandboxRuntimeAvailable) {
    return { kind: "refuse", refusal: noExecutionRoute({ requestedHost, configuredHost }) };
  }

  if (requestedHost && requestedHost !== configuredHost) {
    return {
      kind: "refuse",
      refusal: {
        code: "host_not_allowed",
        // Names the REQUESTED host as the key to set. The old message named the
        // configured host, i.e. the value that was already refusing the call.
        message:
          `exec host not allowed (requested ${requestedHost}; configured tools.exec.host=${configuredHost}). ` +
          `Set tools.exec.host="${requestedHost}" to allow it, or omit host to run on ${configuredHost}.`,
        nextAction: "use_configured_host",
        requestedHost,
        configuredHost,
      },
    };
  }

  const host: ExecHost = requestedHost ?? configuredHost;

  if (host === "sandbox" && !sandboxRuntimeAvailable) {
    // An explicitly requested sandbox fails closed: the caller asked for
    // isolation by name and must not be given a weaker host instead.
    if (requestedHost === "sandbox") {
      return {
        kind: "refuse",
        refusal: {
          code: "sandbox_runtime_unavailable",
          message: [
            "exec host=sandbox is configured, but sandbox runtime is unavailable for this session.",
            'Enable sandbox mode (`agents.defaults.sandbox.mode="non-main"` or `"all"`) or set tools.exec.host to "gateway"/"node".',
          ].join("\n"),
          nextAction: "escalate_to_operator",
          requestedHost,
          configuredHost,
        },
      };
    }

    // Implicit default only: the host was never configured or requested, so the
    // command runs on the gateway host as it always has.
    //
    // Name that host as "gateway" rather than passing "sandbox" through (#389).
    // The value is not cosmetic -- it is the key every downstream boundary keys
    // off, and each one is written as `host === "gateway"`. Returning the
    // sandbox host for a command that demonstrably runs on the gateway silently
    // skipped ALL of them: the runtime-principal identity separation, the
    // gateway allowlist and its approval gate, and the host environment
    // sanitizer that strips NODE_OPTIONS, LD_* and BASH_ENV. It also dropped the
    // caller's `env` overrides, which are merged by that same sanitizer.
    //
    // So the honest host is the safe one here: routing to the host the command
    // actually runs on is what subjects it to that host's rules.
    return {
      kind: "run",
      host: "gateway",
      warning:
        "Warning: no sandbox runtime is available for this session, so this command ran on the gateway host. " +
        "Set tools.exec.host explicitly to make the execution host deliberate.",
    };
  }

  return { kind: "run", host };
}
