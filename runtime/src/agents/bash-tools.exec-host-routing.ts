// Actionable host refusals for exec, including the contradictory-config case (#386).
//
// Background. Two independent settings decide where an exec command runs, and
// nothing reconciles them:
//
//   - `tools.exec.host` (config) fixes the permitted host. Requesting any other
//     host is refused, because the configured host IS the policy. The one
//     exception is the node host, which has its own key (`tools.exec.nodeHost`,
//     default "allow") -- see ExecHostRoutingParams.nodeHostPolicy.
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
// decision out), following runtime/src/jobs/model/plan-routing.ts and the rule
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
  | "no_execution_route"
  /** host=node was allowed by policy, but no computer is attached to run it. */
  | "node_unavailable";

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
       * Set when the resolved host is nominally the sandbox but no runtime
       * exists, so the command actually runs on the runtime host. Long-standing
       * behaviour for an unconfigured host; surfaced rather than changed, so the
       * degraded isolation is at least visible in the output.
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
  /**
   * `tools.exec.nodeHost` (default "allow"). The node host has a policy of its
   * own because the other two hosts belong to the instance and the node does
   * not: a paired Easy Rider computer is the user's own machine, opted in by
   * them, with its own local access-mode gate as the boundary. Under the plain
   * host rule an agent could only ever reach it by making node the default host
   * for EVERY command, which is the opposite of what asking for it once means.
   *
   * "allow" routes an explicit `host: "node"` to the node whatever the
   * configured host is. "deny" leaves the plain host-mismatch refusal in place,
   * so today's behaviour is exactly what `deny` restores.
   */
  nodeHostPolicy: "allow" | "deny";
}

/**
 * The operator-side ways out of the #386 contradiction. Listed on the refusal
 * because the agent cannot apply any of them -- they exist so the escalation
 * carries something the operator can act on directly.
 */
/**
 * Operator-facing, and byte-identical whichever way the call reached this
 * state: the sandbox default could not be met, so the command ran on the
 * runtime host. It is logged once per tool instance, never returned in the tool
 * result.
 */
const NO_SANDBOX_RUNTIME_WARNING =
  "Warning: no sandbox runtime is available for this session, so this command ran on the gateway host. " +
  "Set tools.exec.host explicitly to make the execution host deliberate.";

/**
 * `host: "node"` is permitted and there is no computer to run it on.
 *
 * The 0.3.197 shakedown found this end of the surface unnamed (N4): a node
 * request on an instance with no Rider node produced an ordinary approval
 * preamble reading `Host: gateway`, naming no policy key and no missing node,
 * so the caller could not tell "the computer you asked for is not here" from
 * "your command ran somewhere else". Both facts belong in the refusal: the
 * policy that let the request through, and the registry that has nothing in it.
 */
export function nodeHostUnavailableRefusal(params: {
  configuredHost: ExecHost;
  /** Nodes are paired but none can run commands; the caller says which. */
  detail?: string;
}): ExecHostRefusal {
  return {
    code: "node_unavailable",
    message: [
      params.detail ??
        "exec host=node requires a paired computer and none is attached, so nothing was run " +
          "(the node registry is empty). This requires a companion app or node host.",
      `tools.exec.nodeHost="allow" permits the request, so this is not a policy refusal: ` +
        "the command did NOT run on the gateway host instead.",
      `Attach an Easy Rider computer, or omit host to run on ${params.configuredHost}.`,
      "nextAction: escalate_to_operator",
    ].join("\n"),
    nextAction: "escalate_to_operator",
    requestedHost: "node",
    configuredHost: params.configuredHost,
  };
}

/**
 * `elevated: true` forces the gateway host by design, so it cannot also honour
 * `host: "node"`. Silently taking the gateway is the same defect as N4 in a
 * different clothes: the caller asked for the user's own computer and would be
 * told nothing.
 */
export function elevatedNodeHostRefusal(params: { configuredHost: ExecHost }): ExecHostRefusal {
  return {
    code: "host_not_allowed",
    message: [
      "exec host not allowed (requested node with elevated: true; elevated commands run on the gateway host by design).",
      "Drop elevated to run on the user's Easy Rider computer, or omit host to run elevated on the gateway.",
    ].join(" "),
    nextAction: "use_configured_host",
    requestedHost: "node",
    configuredHost: params.configuredHost,
  };
}

const OPERATOR_FIX_KEYS = [
  'agents.defaults.sandbox.mode: "all" -- give this session a sandbox runtime',
  'tools.exec.host: "gateway" -- allow execution outside the sandbox',
  'tools.exec.nodeHost: "allow" -- let host="node" reach a paired Easy Rider computer',
  "agents.list[].tools.exec.host -- per-agent override for this agent",
];

function noExecutionRoute(params: { requestedHost?: ExecHost; configuredHost: ExecHost }): ExecHostRefusal {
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
 * Elevated calls never reach here: they force the runtime host by design, which
 * is a genuine route and the one escape from the contradiction when the instance
 * allows it.
 */
export function resolveExecHostRouting(params: ExecHostRoutingParams): ExecHostRoutingDecision {
  const { requestedHost, configuredHost, configuredHostIsExplicit, sandboxRuntimeAvailable, nodeHostPolicy } = params;

  // An allowed node request is decided before anything else, including the #386
  // contradiction: that condition is about this instance having no reachable
  // host, and the user's own computer is not this instance's sandbox policy to
  // refuse. Sandbox and gateway requests fall through to the checks below
  // unchanged.
  if (requestedHost === "node" && nodeHostPolicy === "allow") {
    return { kind: "run", host: "node" };
  }

  if (configuredHost === "sandbox" && configuredHostIsExplicit && !sandboxRuntimeAvailable) {
    return { kind: "refuse", refusal: noExecutionRoute({ requestedHost, configuredHost }) };
  }

  // The implicit sandbox default with no runtime behind it. This is the state
  // where an omitted host already runs on the runtime host with the warning
  // below, so it states no policy about where a command may run, and it cannot
  // refuse a caller who names that same host.
  //
  // The 0.3.196 shakedown found the asymmetry that follows from treating it as
  // one (N10): omitting `host` ran and warned "Set tools.exec.host explicitly
  // to make the execution host deliberate", while `host="gateway"` -- the very
  // host the omitted call had just used -- was refused against a
  // `tools.exec.host` nobody had set, and told to "omit host to run on
  // sandbox", which is not what omitting it does. Both forms now take the same
  // decision under the same policy, and the refusal below can only name a
  // policy that exists.
  const implicitSandboxWithoutRuntime =
    configuredHost === "sandbox" && !configuredHostIsExplicit && !sandboxRuntimeAvailable;
  // Scoped to the gateway host, which is where the implicit fallback actually
  // lands. `node` is not this exemption's business: it has its own key above,
  // and a `tools.exec.nodeHost: "deny"` IS a policy statement that must still
  // refuse here. A requested sandbox falls through to the fail-closed branch
  // below either way.
  const requestNamesTheImplicitFallbackHost = implicitSandboxWithoutRuntime && requestedHost === "gateway";

  if (requestedHost && requestedHost !== configuredHost && !requestNamesTheImplicitFallbackHost) {
    return {
      kind: "refuse",
      refusal: {
        code: "host_not_allowed",
        // Names the REQUESTED host as the key to set. The old message named the
        // configured host, i.e. the value that was already refusing the call.
        //
        // A denied node request names its own key instead: telling the operator
        // to set tools.exec.host="node" would move EVERY command onto the user's
        // computer to allow the one that asked for it.
        //
        // For the other hosts it also says WHERE the refusing host came from:
        // `tools.exec.host` when the operator set it, and the session's own
        // default when they did not (a connected command forces the runtime host
        // by design), so a caller is never sent to look for a config key that is
        // not there.
        message:
          requestedHost === "node"
            ? [
                `exec host not allowed (requested node; tools.exec.nodeHost="deny").`,
                `Set tools.exec.nodeHost="allow" to let this agent run commands on the user's Easy Rider computer,`,
                `or omit host to run on ${configuredHost}.`,
              ].join(" ")
            : [
                `exec host not allowed (requested ${requestedHost}; ${
                  configuredHostIsExplicit
                    ? `configured tools.exec.host=${configuredHost}`
                    : `this session resolves to ${configuredHost} by default and tools.exec.host is not set`
                }).`,
                `Set tools.exec.host="${requestedHost}" to allow it, or omit host to run on ${configuredHost}.`,
              ].join(" "),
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
    // command runs on the runtime host as it always has. Warn so the degraded
    // isolation is visible instead of silent.
    return { kind: "run", host, warning: NO_SANDBOX_RUNTIME_WARNING };
  }

  // The same state reached by naming the host the implicit default already
  // lands on. Same decision, same warning, so the operator sees the missing
  // sandbox runtime whichever way the agent asked.
  if (implicitSandboxWithoutRuntime && host === "gateway") {
    return { kind: "run", host, warning: NO_SANDBOX_RUNTIME_WARNING };
  }

  return { kind: "run", host };
}
