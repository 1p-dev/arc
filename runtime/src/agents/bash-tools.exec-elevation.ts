/**
 * Whether an `exec` call runs elevated, as one pure function.
 *
 * The v0.3.193 shakedown recorded elevation availability changing inside a
 * single session with no config write and no restart (N1). The driver's first
 * two `exec` calls, neither carrying an `elevated` key, were logged by the
 * runtime at 21:41:03.979Z and 21:42:06.727Z as `[exec] elevated command` -- a
 * line that sits AFTER the availability gate. Minutes later the same session,
 * and a second independent caller, were refused with
 * `Failing gates: enabled (tools.elevated.enabled / ...)`. Nothing had been
 * written: `openclaw.json` still carried its previous day's mtime and the pod
 * had not restarted. The gate named two config keys, both of which were
 * correct, so the driver went looking in the config and found nothing wrong.
 *
 * The decision was never the config's alone. It reads `ExecToolDefaults.elevated`,
 * a per-run snapshot, and that field is OPTIONAL. The auto-reply path resolves
 * it (`get-reply-run.ts` builds `bashElevated` from `resolveElevatedPermissions`,
 * which is a pure function of the config, the agent and the sender), and the
 * runners downstream of it carry what it built. The run-path consumer census of
 * 2026-09-06 named the callers of `runEmbeddedPiAgent` that passed no
 * `bashElevated` at all: `commands/agent.ts` -- the live agent-run handler for
 * the `agent` RPC, the CLI, HTTP ingress and the plugin SDK --
 * `cron/isolated-agent/run.ts`, `hooks/llm-slug-generator.ts`, and the
 * `voice-call` extension's `response-generator.ts`. A run started that way
 * reaches exec with the field undefined, which `!elevatedDefaults?.enabled`
 * cannot tell apart from "an operator turned tools.elevated.enabled off".
 *
 * Two of those now resolve it, on the operator's ruling of 2026-09-07 and
 * bounded by identity rather than by entry point: a scheduled run resolves the
 * same pure function against the job OWNER's channel identity
 * (`cron/isolated-agent/elevation.ts`), and a spawned subagent inherits its
 * parent run's decision verbatim (`exec-elevation-inheritance.ts`). Neither
 * grants anything the owner's `tools.elevated.allowFrom` entry does not already
 * grant them in chat, and both still answer "unresolved" when there is no owner
 * to ask about. The rest of the list is unchanged.
 *
 * `extensions/llm-task` is the one caller on that list that cannot produce this
 * refusal: it passes `disableTools: true`, so its run has no tools at all and
 * never reaches exec. It is left out of the message on purpose -- a refusal
 * that names a path the operator cannot have taken is a wrong lead, not a
 * longer list.
 *
 * So the answer flips with the entry point, and the message blames the config.
 * Two halves, and this module fixes the second: the decision is one pure
 * function of the resolution the run carries and the call's own arguments, and
 * "this run carried no elevation resolution" is its own answer, in its own
 * words, instead of an accusation against keys that are set correctly. Widening
 * the resolution to the other entry points is a privilege change and is not
 * made here.
 *
 * Fails closed either way: an unresolved run cannot elevate.
 */
import type { ExecElevatedDefaults } from "./bash-tools.exec-types.js";

export type ExecElevatedMode = "off" | "ask" | "full";

export type ExecElevationDecision = {
  /** The mode the command runs under. `off` means an ordinary unelevated run. */
  mode: ExecElevatedMode;
  /** `mode !== "off"`, named because every caller asks it that way. */
  elevated: boolean;
  /**
   * An inherited default was dropped because the command is vault- or
   * connection-backed. Only an INHERITED default is ever dropped; an explicit
   * `elevated: true` is refused further down instead (858c85136).
   */
  droppedForConnectedCommand: boolean;
  /**
   * An inherited default was dropped because the call named `host: "node"`.
   * Elevation forces the gateway host by design, so it cannot apply to a
   * command the caller sent to their own computer. Same rule as the line
   * above and for the same reason: an inherited default is not a request, so
   * it is dropped, never used to refuse. An explicit `elevated: true` with
   * `host: "node"` is still refused, by `elevatedNodeHostRefusal`.
   */
  droppedForNodeHost: boolean;
  /**
   * Why the call cannot have the elevation it explicitly asked for. Present
   * only when the caller asked; an inherited default that cannot apply is
   * silently not applied, exactly as before.
   */
  refusal?: string;
};

export type ExecElevationInputs = {
  /** The elevation this RUN carries. `undefined` = the run resolved none. */
  defaults: ExecElevatedDefaults | undefined;
  /** `params.elevated` as the caller passed it: a boolean, or absent. */
  requested: boolean | undefined;
  /** A vault reference, vaultBinding, connectionRef or vaultImport is in play. */
  isolatedConnectionRequested: boolean;
  /** The call named `host: "node"` -- the user's own Easy Rider computer. */
  nodeHostRequested: boolean;
  /** Reported in the refusal so an operator can tell the two runtimes apart. */
  sandboxed: boolean;
  messageProvider?: string;
  sessionKey?: string;
};

const FIX_IT_KEYS = [
  "Fix-it keys:",
  "- tools.elevated.enabled",
  "- tools.elevated.allowFrom.<provider>",
  "- agents.list[].tools.elevated.enabled",
  "- agents.list[].tools.elevated.allowFrom.<provider>",
];

/** The mode an agent's configured `defaultLevel` maps to, ignoring the gates. */
function defaultMode(defaults: ExecElevatedDefaults | undefined): ExecElevatedMode {
  switch (defaults?.defaultLevel) {
    case "full":
      return "full";
    case "ask":
    case "on":
      return "ask";
    default:
      return "off";
  }
}

function contextLine(inputs: ExecElevationInputs): string | undefined {
  const parts: string[] = [];
  const provider = inputs.messageProvider?.trim();
  const sessionKey = inputs.sessionKey?.trim();
  if (provider) {
    parts.push(`provider=${provider}`);
  }
  if (sessionKey) {
    parts.push(`session=${sessionKey}`);
  }
  return parts.length > 0 ? `Context: ${parts.join(" ")}` : undefined;
}

function buildRefusal(inputs: ExecElevationInputs, gate: "unresolved" | "enabled" | "allowFrom"): string {
  const runtime = inputs.sandboxed ? "sandboxed" : "direct";
  const head = `elevated is not available right now (runtime=${runtime}).`;
  if (gate === "unresolved") {
    // NOT a config fault, and saying so is the whole point: the run that
    // reached here never resolved elevation, so the config keys are innocent
    // and reading them is a dead end. Naming the entry point is what turns an
    // unreproducible flip into a one-line diagnosis.
    return [
      head,
      "Failing gates: unresolved (this run carried no elevation decision)",
      contextLine(inputs),
      "This turn reached exec through a path that does not resolve elevation -- an agent-RPC / CLI / HTTP turn, a voice call, or the session-memory hook's slug generation. Elevation is refused for those runs regardless of configuration, so tools.elevated.* is not the thing to change; the same command on the same agent from an ordinary chat turn is answered by the config.",
      'A scheduled run and a spawned subagent do resolve elevation -- the first from the job owner\'s channel identity, the second from its parent run -- so an unresolved one of those means the job set elevated: "off", the job names no owner (no createdBy, and a sessionKey with no channel sender in it), the job was created in the dashboard and tools.elevated.allowFrom.webchat carries no wildcard, the owner resolved at a level other than "full" (a scheduled run cannot answer an approval, so only the auto-approve level reaches one), or the parent run carried none.',
    ]
      .filter(Boolean)
      .join("\n");
  }
  const gates =
    gate === "enabled"
      ? "enabled (tools.elevated.enabled / agents.list[].tools.elevated.enabled)"
      : "allowFrom (tools.elevated.allowFrom.<provider> / agents.list[].tools.elevated.allowFrom.<provider>)";
  return [head, `Failing gates: ${gates}`, contextLine(inputs), ...FIX_IT_KEYS].filter(Boolean).join("\n");
}

/**
 * The whole decision, from the run's elevation resolution and the call.
 *
 * Order matters and is the pre-existing order: the mode is settled first, an
 * inherited default is dropped for a connected command second, and the gates
 * are consulted only for what is left. That keeps an inherited default that
 * cannot apply silent, which is what it has always been.
 */
export function resolveExecElevation(inputs: ExecElevationInputs): ExecElevationDecision {
  const { defaults } = inputs;
  const configuredMode = defaultMode(defaults);
  const gatesPass = Boolean(defaults?.enabled && defaults.allowed);
  const askedOnTheCall = typeof inputs.requested === "boolean";
  // An explicit request takes the configured LEVEL but not the gates -- the
  // gates are checked below, and only for a request that survives the drop.
  const requestedMode: ExecElevatedMode = askedOnTheCall
    ? inputs.requested
      ? configuredMode === "full"
        ? "full"
        : "ask"
      : "off"
    : gatesPass
      ? configuredMode
      : "off";

  // A connected command runs under the disjoint secure principal, which
  // elevation cannot share. An agent's `defaults.elevated` is not a request,
  // though: left to apply, it made every vault- or connection-backed command
  // that agent issued unrunnable (858c85136).
  const droppedForConnectedCommand = inputs.isolatedConnectionRequested && !askedOnTheCall && requestedMode !== "off";
  // The same rule for the same reason, one host along. Elevation forces the
  // gateway host by design, so it cannot apply to `host: "node"` -- and the
  // 0.3.201 shakedown (N3) recorded what happens when an inherited default is
  // treated as a request there: a plain `exec({command, host:"node"})` on an
  // agent whose default elevation is on was refused with "requested node with
  // elevated: true ... Drop elevated", naming a flag the caller never sent,
  // byte-identical to the call that DID send it, while the true reason -- no
  // computer is attached -- was never reached because the elevated branch runs
  // before host routing. Dropping here lets the request route to the node and
  // be answered by the registry, exactly as it is for an agent with no default.
  const droppedForNodeHost =
    !droppedForConnectedCommand && inputs.nodeHostRequested && !askedOnTheCall && requestedMode !== "off";
  const dropped = droppedForConnectedCommand || droppedForNodeHost;
  const mode: ExecElevatedMode = dropped ? "off" : requestedMode;
  if (mode === "off") {
    return { mode, elevated: false, droppedForConnectedCommand, droppedForNodeHost };
  }
  if (!defaults) {
    return {
      mode: "off",
      elevated: false,
      droppedForConnectedCommand,
      droppedForNodeHost,
      refusal: buildRefusal(inputs, "unresolved"),
    };
  }
  if (!defaults.enabled) {
    return {
      mode: "off",
      elevated: false,
      droppedForConnectedCommand,
      droppedForNodeHost,
      refusal: buildRefusal(inputs, "enabled"),
    };
  }
  if (!defaults.allowed) {
    return {
      mode: "off",
      elevated: false,
      droppedForConnectedCommand,
      droppedForNodeHost,
      refusal: buildRefusal(inputs, "allowFrom"),
    };
  }
  return { mode, elevated: true, droppedForConnectedCommand, droppedForNodeHost };
}
