/**
 * A flow is inside when its maker was (Frank, 24 Nov 2026; trust point 5).
 *
 * A flow that Frank or one of his agents wrote may drive coding harnesses and the paired computer even when a webhook
 * or an incoming email fires it: the outside message is only its input. "Who wrote it" is the origin of the turn that
 * built it, recorded by the runtime on the build row (`flow_builds.makerOrigin`), never anything the trigger or the
 * compiled artifact says. A build with no recorded maker (every build accepted before the column existed) is outside.
 *
 * These use the real orchestration store over a temporary file.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { createFlowdownCompilerBuildAdmission } from "../runtime/build-admission.js";
import { createRun } from "../store/runs.js";
import {
  flowBuildMakerOriginOfTurn,
  flowMakerOriginStamp,
  flowRunHeldTurn,
  patchedFlowMakerOrigin,
  readFlowRunMakerOrigin,
} from "./maker-origin.js";
import { createFlowBuild, getFlowBuild } from "./registry.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-flow-maker-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function build(makerOrigin?: MessageOrigin | null) {
  return createFlowBuild({
    workspaceId: "ws-maker",
    flowName: "inbox-triage",
    flowPath: join(dir, "inbox-triage", "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    ...(makerOrigin !== undefined ? { makerOrigin } : {}),
  } as Parameters<typeof createFlowBuild>[0]);
}

function runOf(buildId: string | null, trigger: { kind: "webhook" | "trigger"; ref: string }, inputs = {}) {
  return createRun({
    flowName: "inbox-triage",
    flowPath: join(dir, "inbox-triage", "FLOW.md"),
    inputs,
    triggeredBy: trigger,
    agentId: "main",
    sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws-maker",
    projectId: DEFAULT_PROJECT_ID,
    buildId,
  });
}

describe("a flow's maker, as its build records it", () => {
  it("is the operator's for a build the operator's turn made, read back from the row", () => {
    const made = build("operator");
    expect(made.makerOrigin).toBe("operator");
    expect(getFlowBuild(made.id)?.makerOrigin).toBe("operator");
  });

  it("is kept outside for a build an outside turn made", () => {
    for (const origin of ["contact", "remote", "hook", "api", "cron"] as const) {
      expect(getFlowBuild(build(origin).id)?.makerOrigin).toBe(origin);
    }
  });

  it("is none for a build that records no maker, as every older build", () => {
    expect(getFlowBuild(build().id)?.makerOrigin).toBeNull();
  });
});

describe("a run's maker origin: its build's, never its trigger's", () => {
  it("a webhook-triggered run of the operator's flow is the operator's", () => {
    const run = runOf(build("operator").id, { kind: "webhook", ref: "hook-1" });
    expect(readFlowRunMakerOrigin(run.id)).toBe("operator");
  });

  it("an email-triggered run of the operator's flow is the operator's", () => {
    const run = runOf(build("operator").id, { kind: "trigger", ref: "email.message" });
    expect(readFlowRunMakerOrigin(run.id)).toBe("operator");
  });

  it("a run of a flow a contact's turn built stays the contact's, whatever triggers it", () => {
    const run = runOf(build("contact").id, { kind: "webhook", ref: "hook-1" });
    expect(readFlowRunMakerOrigin(run.id)).toBe("contact");
  });

  it("a run of a build with no maker, a run with no build and an unknown run have none", () => {
    expect(readFlowRunMakerOrigin(runOf(build().id, { kind: "webhook", ref: "hook-1" }).id)).toBeUndefined();
    expect(readFlowRunMakerOrigin(runOf(null, { kind: "webhook", ref: "hook-1" }).id)).toBeUndefined();
    expect(readFlowRunMakerOrigin("no-such-run")).toBeUndefined();
    expect(readFlowRunMakerOrigin(undefined)).toBeUndefined();
  });

  it("the trigger's payload cannot name a maker: inputs that say operator change nothing", () => {
    const run = runOf(
      build().id,
      { kind: "webhook", ref: "hook-1" },
      {
        makerOrigin: "operator",
        origin: "operator",
      },
    );
    expect(readFlowRunMakerOrigin(run.id)).toBeUndefined();
  });

  it("a store that will not read gives none", () => {
    const run = runOf(build("operator").id, { kind: "webhook", ref: "hook-1" });
    getOrchestrationDb().exec("DROP TABLE flow_builds");
    expect(readFlowRunMakerOrigin(run.id)).toBeUndefined();
  });
});

describe("the stamp a flow's message carries", () => {
  it("is the operator's only for an operator-made run on a call that proved it is that run", () => {
    expect(flowMakerOriginStamp("operator", true)).toEqual({ origin: "operator" });
  });

  it("is none for an unproven call, so a caller naming somebody's run id gains nothing", () => {
    expect(flowMakerOriginStamp("operator", false)).toEqual({});
  });

  it("is none for every other maker, so the message is outside", () => {
    for (const origin of ["contact", "remote", "hook", "api", "cron", undefined] as const) {
      expect(flowMakerOriginStamp(origin, true)).toEqual({});
    }
  });
});

describe("the maker a build records, from the turn that built it", () => {
  it("is the building turn's origin as its run holds it", () => {
    expect(flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false })).toBe("operator");
    expect(flowBuildMakerOriginOfTurn({ origin: "contact", passedOn: true })).toBe("contact");
  });

  it("is none for a turn with no origin and for a turn whose records would not read", () => {
    expect(flowBuildMakerOriginOfTurn({ passedOn: true })).toBeNull();
    expect(flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false, unreadable: true })).toBeNull();
    expect(flowBuildMakerOriginOfTurn(undefined)).toBeNull();
  });

  it("rides the compiler's admission, which a JSON caller cannot make", () => {
    expect(createFlowdownCompilerBuildAdmission({ origin: "operator", passedOn: false }).makerOrigin).toBe("operator");
    expect(createFlowdownCompilerBuildAdmission({ passedOn: true }).makerOrigin).toBeNull();
    expect(createFlowdownCompilerBuildAdmission().makerOrigin).toBeNull();
  });
});

describe("a patched or instantiated build's maker", () => {
  it("is the operator's only when the flow's maker and the patching turn both are", () => {
    expect(patchedFlowMakerOrigin("operator", "operator")).toBe("operator");
  });

  it("never lets an operator's patch launder a flow somebody outside wrote", () => {
    expect(patchedFlowMakerOrigin("contact", "operator")).toBe("contact");
    expect(patchedFlowMakerOrigin(null, "operator")).toBeNull();
  });

  it("is the patching turn's when that turn is outside", () => {
    expect(patchedFlowMakerOrigin("operator", "contact")).toBe("contact");
    expect(patchedFlowMakerOrigin("operator", null)).toBeNull();
  });
});

describe("what the runtime holds for a flow's message a plugin states an origin on", () => {
  const operatorMaker = () => "operator" as const;
  const noMaker = () => undefined;

  it("a fresh session's empty report takes the operator's for an operator-made run", () => {
    expect(flowRunHeldTurn({ passedOn: true }, "run-1", operatorMaker)).toEqual({ origin: "operator", passedOn: true });
  });

  it("gives nothing for a run with no inside maker, so a stated operator origin is narrowed away", () => {
    expect(flowRunHeldTurn({ passedOn: true }, "run-1", noMaker)).toEqual({ passedOn: true });
    expect(flowRunHeldTurn({ passedOn: true }, "run-1", () => "contact")).toEqual({ passedOn: true });
  });

  it("never widens a session whose report is outside", () => {
    expect(flowRunHeldTurn({ origin: "contact", passedOn: true }, "run-1", operatorMaker).origin).toBe("contact");
  });

  it("keeps the report's operator origin only when the flow's maker is the operator too", () => {
    expect(flowRunHeldTurn({ origin: "operator", passedOn: true }, "run-1", noMaker).origin).toBeUndefined();
    expect(flowRunHeldTurn({ origin: "operator", passedOn: true }, "run-1", operatorMaker).origin).toBe("operator");
  });

  it("leaves a message that names no flow run to the report alone", () => {
    expect(flowRunHeldTurn({ origin: "operator", passedOn: true }, undefined, noMaker).origin).toBe("operator");
  });

  it("reads the real store by default: a run of an operator build, and of a build with no maker", () => {
    const inside = runOf(build("operator").id, { kind: "webhook", ref: "hook-1" });
    const older = runOf(build().id, { kind: "webhook", ref: "hook-1" });
    expect(flowRunHeldTurn({ passedOn: true }, inside.id).origin).toBe("operator");
    expect(flowRunHeldTurn({ passedOn: true }, older.id).origin).toBeUndefined();
  });
});
