/**
 * The exec elevation decision, pinned as the pure function it now is.
 *
 * N1 of the v0.3.193 shakedown: elevation availability changed inside one
 * session with no config write and no restart. Two `exec` calls with no
 * `elevated` key were logged `[exec] elevated command`; minutes later the same
 * session was refused with `Failing gates: enabled`, naming two config keys that
 * were both set correctly.
 *
 * The hidden third input is the per-run `ExecToolDefaults.elevated` snapshot,
 * which some entry points resolve and others leave undefined. These pin the
 * flip itself -- one config, two runs, two answers -- and pin that the
 * unresolved run now says which of the two it is.
 */
import { describe, expect, it } from "vitest";
import { resolveExecElevation } from "./bash-tools.exec-elevation.js";
import type { ExecElevatedDefaults } from "./bash-tools.exec-types.js";

const RESOLVED_ON: ExecElevatedDefaults = { enabled: true, allowed: true, defaultLevel: "on" };
const RESOLVED_FULL: ExecElevatedDefaults = { enabled: true, allowed: true, defaultLevel: "full" };
const RESOLVED_OFF_LEVEL: ExecElevatedDefaults = { enabled: true, allowed: true, defaultLevel: "off" };
const RESOLVED_ASK_LEVEL: ExecElevatedDefaults = { enabled: true, allowed: true, defaultLevel: "ask" };
const DISABLED: ExecElevatedDefaults = { enabled: false, allowed: false, defaultLevel: "on" };
const NOT_ALLOWED: ExecElevatedDefaults = { enabled: true, allowed: false, defaultLevel: "on" };
const DISABLED_FULL: ExecElevatedDefaults = { enabled: false, allowed: false, defaultLevel: "full" };
const NOT_ALLOWED_FULL: ExecElevatedDefaults = { enabled: true, allowed: false, defaultLevel: "full" };

function decide(overrides: Partial<Parameters<typeof resolveExecElevation>[0]>) {
  return resolveExecElevation({
    defaults: RESOLVED_ON,
    requested: undefined,
    isolatedConnectionRequested: false,
    nodeHostRequested: false,
    sandboxed: false,
    messageProvider: "webchat",
    sessionKey: "agent:main:dashboard:abc",
    ...overrides,
  });
}

describe("resolveExecElevation -- the flip", () => {
  it("answers the same call two ways for the same config, and says which run it was", () => {
    // The shakedown's two moments, side by side. Left: a turn whose run
    // resolved elevation. Right: the identical call on a run that resolved
    // none, which is what an agent-RPC, CLI, HTTP or scheduled turn reaches
    // exec with. This asymmetry is the finding.
    const resolvedRun = decide({ defaults: RESOLVED_FULL });
    const unresolvedRun = decide({ defaults: undefined });

    expect(resolvedRun.elevated).toBe(true);
    expect(unresolvedRun.elevated).toBe(false);
    // Fails closed, which is the safe direction and always was.
    expect(unresolvedRun.refusal).toBeUndefined();
  });

  it("names the run, not the config, when an explicit request meets an unresolved run", () => {
    // The old message said `Failing gates: enabled (tools.elevated.enabled /
    // agents.list[].tools.elevated.enabled)` here. Both keys were correct on
    // the instance, so the driver read the config, found nothing, and could not
    // diagnose it. BEHAVIOUR: this refusal text changes.
    const refusal = decide({ defaults: undefined, requested: true }).refusal ?? "";

    expect(refusal).toContain("elevated is not available right now (runtime=direct)");
    expect(refusal).toContain("Failing gates: unresolved");
    expect(refusal).toContain("this run carried no elevation decision");
    expect(refusal).toContain("Context: provider=webchat session=agent:main:dashboard:abc");
    // The accusation the config did not deserve.
    expect(refusal).not.toContain("tools.elevated.enabled");
  });

  it("names every entry point that can actually produce it, and no others", () => {
    // The list is a diagnosis, so it is exactly the set of callers that pass no
    // `bashElevated` AND can reach exec. The run-path consumer census of
    // 2026-09-06 found two the message had never named: the voice-call
    // extension and the session-memory hook's slug generator, both of which run
    // the embedded agent tool-capable with no elevation resolved.
    // BEHAVIOUR: this refusal text changes.
    const refusal = decide({ defaults: undefined, requested: true }).refusal ?? "";

    expect(refusal).toContain("an agent-RPC / CLI / HTTP turn");
    expect(refusal).toContain("a voice call");
    expect(refusal).toContain("the session-memory hook's slug generation");
    // `extensions/llm-task` is on the same census list and is deliberately
    // absent: it passes `disableTools: true`, so its run has no tools and can
    // never reach exec. Naming a path the operator cannot have taken is a wrong
    // lead, not a longer list.
    expect(refusal).not.toContain("llm-task");
  });

  it("no longer says a scheduled run or a subagent cannot resolve elevation, and says what to look at instead", () => {
    // Both DO resolve it now (operator ruling, 2026-09-07): a scheduled run from
    // the job owner's channel identity, a subagent from its parent run. Leaving
    // them on the "never resolves" list would send an operator whose cron job is
    // unresolved looking for a defect instead of at the three things that
    // actually produce it. BEHAVIOUR: this refusal text changes.
    const refusal = decide({ defaults: undefined, requested: true }).refusal ?? "";

    expect(refusal).not.toContain("does not resolve elevation -- a scheduled run");
    expect(refusal).toContain("A scheduled run and a spawned subagent do resolve elevation");
    expect(refusal).toContain('elevated: "off"');
    // Since the 2026-09-11 ruling a job that names no owner runs as the
    // operator's, so "no owner" is no longer a cause; the text says so.
    expect(refusal).toContain("a job that names no owner runs as the operator's");
    // The tenant's actual shape: a dashboard-created task with no wildcard.
    expect(refusal).toContain("tools.elevated.allowFrom.webchat is written without a wildcard");
    expect(refusal).toContain("the parent run carried none");
    // NOT a cause any more, and listing it would send an operator looking for
    // an owner who resolved fine: since the table decides what a level means,
    // an owner who resolves at `on` carries that level into the run, and the
    // run is unresolved only when there was nobody to resolve.
    expect(refusal).not.toContain('resolved at a level other than "full"');
  });

  it("still blames the config when the config is what refused", () => {
    // The control for the pin above: an operator who turned elevation off is
    // told exactly that, with the keys, as before.
    const disabled = decide({ defaults: DISABLED, requested: true }).refusal ?? "";
    expect(disabled).toContain("Failing gates: enabled (tools.elevated.enabled");
    expect(disabled).toContain("- tools.elevated.allowFrom.<provider>");
    expect(disabled).not.toContain("unresolved");

    const notAllowed = decide({ defaults: NOT_ALLOWED, requested: true }).refusal ?? "";
    expect(notAllowed).toContain("Failing gates: allowFrom (tools.elevated.allowFrom.<provider>");
    expect(notAllowed).not.toContain("unresolved");
  });

  it("reports the sandboxed runtime in the refusal", () => {
    expect(decide({ defaults: undefined, requested: true, sandboxed: true }).refusal).toContain("runtime=sandboxed");
  });
});

/**
 * The table, cell by cell. An inherited level is AVAILABILITY, not a request:
 *
 * | inherited level | call says nothing | `elevated: true`    | `elevated: false` |
 * |-----------------|-------------------|---------------------|-------------------|
 * | `off` or none   | unelevated        | refused             | unelevated        |
 * | `on` or `ask`   | unelevated        | elevated, mode ask  | unelevated        |
 * | `full`          | elevated, full    | elevated, mode full | unelevated        |
 *
 * BEHAVIOUR, and the whole point of 0.3.206: the middle-left cell used to read
 * "elevated, mode ask". A chat turn resolves `on` by default, so that cell put
 * EVERY command of such a run on the gateway host in front of the empty tenant
 * allowlist, and the operator got a 120 s approval card per command. Thirteen
 * of them in one chat on 2026-09-07; ten expired unanswered and their commands
 * were dropped unrun.
 */
describe("resolveExecElevation -- the nine cells", () => {
  it("row 1: an off level or no resolution at all never elevates, and refuses a request", () => {
    // Column 1: nothing asked.
    expect(decide({ defaults: RESOLVED_OFF_LEVEL }).mode).toBe("off");
    expect(decide({ defaults: RESOLVED_OFF_LEVEL }).refusal).toBeUndefined();
    expect(decide({ defaults: undefined }).mode).toBe("off");
    expect(decide({ defaults: undefined }).refusal).toBeUndefined();

    // Column 2: the call asked. A level of `off` is a no, not a question, and
    // says which of the two refused -- the gates pass here, so blaming
    // tools.elevated.* would be a wrong lead.
    const offLevel = decide({ defaults: RESOLVED_OFF_LEVEL, requested: true });
    expect(offLevel.mode).toBe("off");
    expect(offLevel.elevated).toBe(false);
    expect(offLevel.refusal ?? "").toContain("Failing gates: level");
    expect(offLevel.refusal ?? "").toContain('elevation level is "off"');
    expect(offLevel.refusal ?? "").not.toContain("tools.elevated.enabled");
    expect(offLevel.refusal ?? "").toContain("- /elevated on (this conversation)");
    expect(decide({ defaults: undefined, requested: true }).refusal ?? "").toContain("Failing gates: unresolved");

    // Column 3: the call opted out.
    expect(decide({ defaults: RESOLVED_OFF_LEVEL, requested: false }).mode).toBe("off");
    expect(decide({ defaults: undefined, requested: false }).refusal).toBeUndefined();
  });

  it("row 2: an inherited on or ask elevates nothing, and answers a request in ask mode", () => {
    // Column 1: an inherited `on` is availability, not a request.
    expect(decide({ defaults: RESOLVED_ON }).mode).toBe("off");
    expect(decide({ defaults: RESOLVED_ON }).elevated).toBe(false);
    expect(decide({ defaults: RESOLVED_ON }).refusal).toBeUndefined();
    expect(decide({ defaults: RESOLVED_ASK_LEVEL }).mode).toBe("off");
    expect(decide({ defaults: RESOLVED_ASK_LEVEL }).refusal).toBeUndefined();

    // Column 2: asking is what a call has to do for itself, and then the
    // allowlist gate answers it (with a card only if anybody can be asked).
    expect(decide({ defaults: RESOLVED_ON, requested: true })).toMatchObject({ mode: "ask", elevated: true });
    expect(decide({ defaults: RESOLVED_ASK_LEVEL, requested: true })).toMatchObject({ mode: "ask", elevated: true });

    // Column 3.
    expect(decide({ defaults: RESOLVED_ON, requested: false }).mode).toBe("off");
  });

  it("row 3: full is the level that runs without asking, so it is the one that is inherited", () => {
    expect(decide({ defaults: RESOLVED_FULL })).toMatchObject({ mode: "full", elevated: true });
    expect(decide({ defaults: RESOLVED_FULL, requested: true })).toMatchObject({ mode: "full", elevated: true });
    const optedOut = decide({ defaults: RESOLVED_FULL, requested: false });
    expect(optedOut.mode).toBe("off");
    expect(optedOut.elevated).toBe(false);
    expect(optedOut.refusal).toBeUndefined();
  });

  it("checks the gates for every cell that would elevate, and stays silent when nothing asked", () => {
    // Gated: an inherited default that cannot apply is silently not applied,
    // and an explicit request meets the gate refusal that names the key.
    for (const defaults of [DISABLED, NOT_ALLOWED, DISABLED_FULL, NOT_ALLOWED_FULL]) {
      expect(decide({ defaults }).mode).toBe("off");
      expect(decide({ defaults }).refusal).toBeUndefined();
      expect(decide({ defaults, requested: true }).mode).toBe("off");
      expect(decide({ defaults, requested: true }).refusal).toBeTruthy();
    }
    expect(decide({ defaults: DISABLED_FULL, requested: true }).refusal ?? "").toContain("Failing gates: enabled");
    expect(decide({ defaults: NOT_ALLOWED_FULL, requested: true }).refusal ?? "").toContain("Failing gates: allowFrom");
  });
});

describe("resolveExecElevation -- connected commands", () => {
  it("drops an inherited default for a vault- or connection-backed command", () => {
    // 858c85136: an inherited default is not a request, and left to apply it
    // made every connected command that agent issued unrunnable.
    const decision = decide({ defaults: RESOLVED_FULL, isolatedConnectionRequested: true });
    expect(decision).toMatchObject({ mode: "off", elevated: false, droppedForConnectedCommand: true });
    expect(decision.refusal).toBeUndefined();
  });

  it("does not report a drop when there was no elevation to drop", () => {
    // The control: `droppedForConnectedCommand` drives an operator log line, so
    // it must not fire for an agent that was never going to be elevated.
    expect(decide({ defaults: RESOLVED_OFF_LEVEL, isolatedConnectionRequested: true }).droppedForConnectedCommand).toBe(
      false,
    );
    // Including a level that no longer inherits: there is nothing to drop.
    expect(decide({ defaults: RESOLVED_ON, isolatedConnectionRequested: true }).droppedForConnectedCommand).toBe(false);
    expect(decide({ defaults: undefined, isolatedConnectionRequested: true }).droppedForConnectedCommand).toBe(false);
    expect(decide({ defaults: DISABLED, isolatedConnectionRequested: true }).droppedForConnectedCommand).toBe(false);
  });

  it("keeps an EXPLICIT request through the drop, so the guard downstream can name it", () => {
    // Only the inherited default is dropped. An explicit `elevated: true` on a
    // connected command survives here and is refused further down with the
    // message that names elevation as the cause.
    expect(decide({ defaults: RESOLVED_ON, requested: true, isolatedConnectionRequested: true })).toMatchObject({
      mode: "ask",
      elevated: true,
      droppedForConnectedCommand: false,
    });
  });

  it("is a pure function -- same inputs, same answer, however often it is asked", () => {
    const inputs = {
      defaults: RESOLVED_FULL,
      requested: undefined,
      isolatedConnectionRequested: false,
      nodeHostRequested: false,
      sandboxed: false,
      messageProvider: "webchat",
      sessionKey: "agent:main:dashboard:abc",
    } as const;
    expect(resolveExecElevation({ ...inputs })).toEqual(resolveExecElevation({ ...inputs }));
  });
});

describe("resolveExecElevation -- the node host", () => {
  it("drops an inherited default for host=node, and reports the drop", () => {
    // 0.3.201 shakedown N3. Elevation forces the gateway host by design, so an
    // agent default cannot apply to the user's own computer. Dropping it is the
    // same rule as the connected-command drop above: an inherited default is
    // not a request, so it is never used to refuse.
    const decision = decide({ defaults: RESOLVED_FULL, nodeHostRequested: true });
    expect(decision).toMatchObject({ mode: "off", elevated: false, droppedForNodeHost: true });
    expect(decision.refusal).toBeUndefined();
  });

  it("keeps an EXPLICIT elevated:true through the drop, so host routing can refuse it by name", () => {
    // The distinction the shakedown could not make from the caller's side: the
    // explicit request survives and is answered by elevatedNodeHostRefusal, the
    // inherited one is dropped and answered by the node registry.
    expect(decide({ defaults: RESOLVED_ON, requested: true, nodeHostRequested: true })).toMatchObject({
      mode: "ask",
      elevated: true,
      droppedForNodeHost: false,
    });
  });

  it("does not report a drop when there was no elevation to drop", () => {
    // droppedForNodeHost drives an operator log line: it must not fire for an
    // agent that was never going to be elevated on any host.
    expect(decide({ defaults: RESOLVED_OFF_LEVEL, nodeHostRequested: true }).droppedForNodeHost).toBe(false);
    expect(decide({ defaults: RESOLVED_ON, nodeHostRequested: true }).droppedForNodeHost).toBe(false);
    expect(decide({ defaults: undefined, nodeHostRequested: true }).droppedForNodeHost).toBe(false);
    expect(decide({ defaults: DISABLED, nodeHostRequested: true }).droppedForNodeHost).toBe(false);
    expect(decide({ defaults: NOT_ALLOWED, nodeHostRequested: true }).droppedForNodeHost).toBe(false);
  });

  it("leaves the gateway host alone -- an inherited default still elevates there", () => {
    // The control that stops this drop widening into "elevation never applies":
    // the same agent, the same call, no host asked for.
    expect(decide({ defaults: RESOLVED_FULL, nodeHostRequested: false })).toMatchObject({
      elevated: true,
      droppedForNodeHost: false,
    });
  });

  it("attributes the drop to the connected command when both apply", () => {
    // A vault-backed command sent to a node is dropped once, and the operator
    // log line names the runtime identity that actually took it.
    const decision = decide({ defaults: RESOLVED_FULL, isolatedConnectionRequested: true, nodeHostRequested: true });
    expect(decision).toMatchObject({
      mode: "off",
      elevated: false,
      droppedForConnectedCommand: true,
      droppedForNodeHost: false,
    });
  });
});
