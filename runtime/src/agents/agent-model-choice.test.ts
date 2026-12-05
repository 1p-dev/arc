import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPin } from "../config/sessions/types.js";

/**
 * The one gate for an agent's choice of a model outside routing
 * (agent-model-choice.ts): the switch first, then words the operator is
 * RECORDED as writing that name the model, read by Player One, never taken on
 * trust: their message in this turn, a scheduled job they wrote, and inside an
 * arc they approved, the brief and directives handed down to the session.
 * The routing store is real; the arc and the session rows are stood in for.
 */

const arc = vi.hoisted(() => ({
  approved: false,
  pins: [] as unknown[],
  above: new Set<string>(),
}));

vi.mock("../sessions/arc-approval.js", () => ({
  approvedArcOf: () => (arc.approved ? { arcKey: "agent:main:main", approvedAt: 1 } : null),
}));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({ cfg: {}, canonicalKey: sessionKey, entry: { pins: arc.pins } }),
}));

vi.mock("../sessions/session-subtree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-subtree.js")>()),
  isSessionAncestor: ({ ancestorKey }: { ancestorKey: string }) => arc.above.has(ancestorKey),
}));

const { resolveAgentModelChoice } = await import("./agent-model-choice.js");
const { holdRunOperatorText, operatorTextOfRun, RUN_OPERATOR_WORDS_WHERE } = await import("./run-operator-text.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } =
  await import("./routing/store.js");
const { applyJobPatch } = await import("../cron/service/jobs.js");
const { operatorWordsOfJob } = await import("../cron/written-by.js");

const RUN = "run-agent-choice";
const SESSION = "agent:main:chat-choice";
const sol = { provider: "openai", model: "gpt-6-sol", names: ["GPT-6 Sol"], routable: false };
const caller = { runId: RUN, sessionKey: SESSION };

let root: string;
let release: () => void = () => {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-model-choice-"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  arc.approved = false;
  arc.pins = [];
  arc.above = new Set();
});

afterEach(() => {
  release();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the switch decides first", () => {
  it("refuses with the switch off, whatever instruction names the model", async () => {
    release = holdRunOperatorText(RUN, "Use GPT-6 Sol for this one.");
    for (const instruction of [undefined, "message", "job:j1", "pin:p1", "notes/use-sol.md"]) {
      const choice = await resolveAgentModelChoice({ ...sol, caller, instruction });
      expect(choice, String(instruction)).toMatchObject({ outcome: "refused", agentsMayAsk: false });
    }
  });

  it("honours an explicit operator pick with the switch off when opted in for non-chat calls, and still refuses without a mention", async () => {
    const xai = { provider: "xai", model: "grok-imagine-image-2.0", routable: false };
    release = holdRunOperatorText(RUN, "Use xai for this poster.");
    // Chat default remains refused.
    expect(await resolveAgentModelChoice({ ...xai, caller })).toMatchObject({
      outcome: "refused",
      agentsMayAsk: false,
    });
    // Non-chat opt-in honours the explicit operator pick in this turn.
    expect(await resolveAgentModelChoice({ ...xai, caller, honourExplicitPickWhenSwitchOff: true })).toEqual({
      outcome: "told",
      agentsMayAsk: false,
      toldBy: "the operator's message in this turn",
    });
    release();
    // Without an operator mention, non-chat still refuses while the switch is off.
    release = holdRunOperatorText(RUN, "Make a poster.");
    expect(await resolveAgentModelChoice({ ...xai, caller, honourExplicitPickWhenSwitchOff: true })).toMatchObject({
      outcome: "refused",
      agentsMayAsk: false,
    });
  });

  it("leaves a model the rule lets run by itself free, with the switch off or on", async () => {
    expect((await resolveAgentModelChoice({ ...sol, routable: true, caller })).outcome).toBe("free");
    setAgentsMayAskOutsideRouting(true);
    expect((await resolveAgentModelChoice({ ...sol, routable: true, caller })).outcome).toBe("free");
  });
});

describe("with the switch on, an instruction the operator wrote that names the model", () => {
  beforeEach(() => {
    setAgentsMayAskOutsideRouting(true);
  });

  it("goes ahead on the operator's message in this turn, and asks when it does not name the model", async () => {
    release = holdRunOperatorText(RUN, "Pin GPT-6 Sol and run the review.");
    expect(await resolveAgentModelChoice({ ...sol, caller })).toEqual({
      outcome: "told",
      agentsMayAsk: true,
      toldBy: "the operator's message in this turn",
    });
    release();
    release = holdRunOperatorText(RUN, "Run the review.");
    expect(await resolveAgentModelChoice({ ...sol, caller })).toMatchObject({ outcome: "ask", agentsMayAsk: true });
  });

  it("asks on a cited job, directive, pin, instruction file or workspace file: a source is read by Player One, never named by the agent", async () => {
    // Even with the operator's own message naming the model: the cited source is what is checked.
    release = holdRunOperatorText(RUN, "Use GPT-6 Sol.");
    for (const instruction of [
      "job:nightly",
      "pin:op",
      "instructions:site",
      "arc-repos/acme/directives/review.md",
      "file:notes.md",
    ]) {
      expect(await resolveAgentModelChoice({ ...sol, caller, instruction }), instruction).toMatchObject({
        outcome: "ask",
        notTold: expect.stringContaining(`Arc keeps no record that the operator wrote "${instruction}"`),
      });
    }
  });
});

describe("whose words count", () => {
  const dashboard = { prompt: "use sol", senderIsOwner: true, trigger: "user", messageChannel: "webchat" };

  it("holds the operator's message typed in the dashboard, and a harness's with mcp.owner", () => {
    expect(operatorTextOfRun(dashboard)).toBe("use sol");
    expect(
      operatorTextOfRun({
        prompt: "use sol",
        senderIsOwner: true,
        trigger: "user",
        ownerAuthoritySource: "delegated",
        inputProvenance: { kind: "remote_peer" } as never,
      }),
    ).toBe("use sol");
  });

  it("holds nothing from a scheduled run, a stranger, another agent, a system entry, a channel or a harness without mcp.owner", () => {
    expect(operatorTextOfRun({ ...dashboard, trigger: "cron" })).toBeUndefined();
    expect(operatorTextOfRun({ ...dashboard, trigger: "heartbeat" })).toBeUndefined();
    expect(operatorTextOfRun({ ...dashboard, senderIsOwner: false })).toBeUndefined();
    expect(operatorTextOfRun({ ...dashboard, inputProvenance: { kind: "inter_session" } as never })).toBeUndefined();
    expect(operatorTextOfRun({ ...dashboard, inputSystemEntry: {} })).toBeUndefined();
    expect(operatorTextOfRun({ ...dashboard, messageChannel: "telegram" })).toBeUndefined();
    expect(
      operatorTextOfRun({
        prompt: "use sol",
        senderIsOwner: true,
        trigger: "user",
        ownerAuthoritySource: "connection",
        inputProvenance: { kind: "remote_peer" } as never,
      }),
    ).toBeUndefined();
  });
});

/** A job as the store holds it, with the operator's words naming the model. */
function nightlyJob(writtenBy?: "operator") {
  return {
    id: "nightly",
    name: "Nightly review",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every" as const, everyMs: 60_000 },
    sessionTarget: "isolated" as const,
    wakeMode: "now" as const,
    payload: { kind: "agentTurn" as const, message: "Review the day's merges on GPT-6 Sol." },
    state: {},
    ...(writtenBy ? { writtenBy } : {}),
  };
}

/** What the cron runner holds for the job's run (cron/isolated-agent/run.ts). */
function holdJobRun(job: ReturnType<typeof nightlyJob>): () => void {
  return holdRunOperatorText(RUN, operatorWordsOfJob(job), RUN_OPERATOR_WORDS_WHERE.job(job.name));
}

const MANAGER = "agent:main:mgr";
const WORKER_SESSION = "agent:builder:worker";
const worker = { runId: "run-worker", sessionKey: WORKER_SESSION };

function pinnedNote(text: string, by: SessionPin["by"]): SessionPin {
  return { id: `text:${Math.random().toString(16).slice(2, 10)}`, kind: "text", value: text, by, at: 1 };
}

describe("a scheduled job the operator wrote", () => {
  beforeEach(() => {
    setAgentsMayAskOutsideRouting(true);
  });

  it("goes ahead in the run of a job the operator's own connection wrote that names the model", async () => {
    release = holdJobRun(nightlyJob("operator"));
    expect(await resolveAgentModelChoice({ ...sol, caller })).toEqual({
      outcome: "told",
      agentsMayAsk: true,
      toldBy: `the operator's scheduled job "Nightly review" this turn runs`,
    });
  });

  it("asks in the run of a job an agent made, or of an operator's job an agent then edited", async () => {
    release = holdJobRun(nightlyJob());
    expect(await resolveAgentModelChoice({ ...sol, caller })).toMatchObject({ outcome: "ask" });
    release();

    // The gateway clears the stamp on any edit but the operator's own (cron/written-by.ts).
    const edited = nightlyJob("operator");
    applyJobPatch(edited as never, { writtenBy: undefined, payload: { kind: "agentTurn", message: "Use GPT-6 Sol." } });
    expect(edited.writtenBy).toBeUndefined();
    release = holdJobRun(edited);
    expect(await resolveAgentModelChoice({ ...sol, caller })).toMatchObject({
      outcome: "ask",
      notTold: expect.stringContaining("this turn did not start with the operator's own words"),
    });
  });
});

describe("an arc the operator approved", () => {
  beforeEach(() => {
    setAgentsMayAskOutsideRouting(true);
    arc.above = new Set([MANAGER, "agent:main:main"]);
  });

  it("goes ahead for an agent inside it whose brief, pinned by its manager, names the model", async () => {
    arc.approved = true;
    arc.pins = [pinnedNote("Brief: run the review on GPT-6 Sol.", { sessionKey: MANAGER, label: "lead" })];
    for (const instruction of [undefined, "pins"]) {
      expect(await resolveAgentModelChoice({ ...sol, caller: worker, instruction }), String(instruction)).toEqual({
        outcome: "told",
        agentsMayAsk: true,
        toldBy: "the brief and directives pinned to you in an arc the operator approved",
      });
    }
  });

  it("asks in an arc nobody approved, whatever its brief says", async () => {
    arc.pins = [pinnedNote("Brief: run the review on GPT-6 Sol.", { sessionKey: MANAGER })];
    expect(await resolveAgentModelChoice({ ...sol, caller: worker, instruction: "pins" })).toMatchObject({
      outcome: "ask",
      notTold: "this session is not working inside an arc the operator approved",
    });
  });

  it("asks when the only note naming the model is one the agent pinned to itself", async () => {
    arc.approved = true;
    arc.pins = [
      pinnedNote("Use GPT-6 Sol.", { sessionKey: WORKER_SESSION }),
      pinnedNote("Brief: write the report.", { operator: true }),
    ];
    expect(await resolveAgentModelChoice({ ...sol, caller: worker })).toMatchObject({ outcome: "ask" });
  });
});

describe("with the switch off", () => {
  it("refuses an operator's job, an approved arc's brief and the operator's message alike", async () => {
    arc.approved = true;
    arc.above = new Set([MANAGER]);
    arc.pins = [pinnedNote("Use GPT-6 Sol.", { sessionKey: MANAGER })];
    release = holdJobRun(nightlyJob("operator"));
    for (const choice of [
      await resolveAgentModelChoice({ ...sol, caller }),
      await resolveAgentModelChoice({ ...sol, caller: worker, instruction: "pins" }),
    ]) {
      expect(choice).toEqual({ outcome: "refused", agentsMayAsk: false });
    }
  });
});
