import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The one gate for an agent's choice of a model outside routing
 * (agent-model-choice.ts): the switch first, then an instruction the operator
 * is RECORDED as writing that names the model, checked, never taken on trust.
 * The routing store is real; the job store is stubbed at its owner.
 */

const state = vi.hoisted(() => ({ jobs: [] as unknown[] }));

vi.mock("../cron/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cron/store.js")>()),
  loadCronStore: async () => ({ version: 1, jobs: state.jobs }),
}));

const { resolveAgentModelChoice, cronJobMadeByOperator } = await import("./agent-model-choice.js");
const { holdRunOperatorText, operatorTextOfRun } = await import("./run-operator-text.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } = await import(
  "./routing/store.js"
);

const RUN = "run-agent-choice";
const SESSION = "agent:main:chat-choice";
const sol = { provider: "openai", model: "gpt-6-sol", names: ["GPT-6 Sol"], routable: false };
const caller = { runId: RUN, sessionKey: SESSION };

function job(params: { id: string; madeBy: "dashboard" | "agent"; message: string }) {
  return {
    id: params.id,
    name: params.id,
    // The dashboard's scheduler stamps its chat client; the cron tool stamps the turn's sender and names its chat.
    createdBy:
      params.madeBy === "dashboard"
        ? { provider: "webchat", senderId: "player-one-control-ui" }
        : { provider: "webchat", senderId: "operator" },
    ...(params.madeBy === "agent" ? { sessionKey: SESSION } : {}),
    payload: { kind: "agentTurn", message: params.message, origin: "operator" },
  };
}

let root: string;
let release: () => void = () => {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-model-choice-"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  state.jobs = [];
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
    state.jobs = [job({ id: "j1", madeBy: "dashboard", message: "review on gpt-6-sol" })];
    for (const instruction of [undefined, "job:j1", "pin:p1", "notes/use-sol.md"]) {
      const choice = await resolveAgentModelChoice({ ...sol, caller, instruction });
      expect(choice, String(instruction)).toMatchObject({ outcome: "refused", agentsMayAsk: false });
    }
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

  it("goes ahead on a scheduled job the operator made, and asks on one an agent made", async () => {
    state.jobs = [
      job({ id: "operators", madeBy: "dashboard", message: "Every night, review the PRs on gpt-6-sol." }),
      job({ id: "agents", madeBy: "agent", message: "Every night, review the PRs on gpt-6-sol." }),
    ];
    expect(await resolveAgentModelChoice({ ...sol, caller, instruction: "job:operators" })).toMatchObject({
      outcome: "told",
      toldBy: `the operator's scheduled job "operators"`,
    });
    expect(await resolveAgentModelChoice({ ...sol, caller, instruction: "job:agents" })).toMatchObject({
      outcome: "ask",
      notTold: `scheduled job "agents" was not made by the operator`,
    });
  });

  it("asks on a directive, a pin, an instruction file or a workspace file, which carry no recorded operator origin", async () => {
    for (const instruction of ["pin:op", "instructions:site", "arc-repos/acme/directives/review.md", "file:notes.md"]) {
      expect(await resolveAgentModelChoice({ ...sol, caller, instruction }), instruction).toMatchObject({
        outcome: "ask",
        notTold: `Player One keeps no record that the operator wrote "${instruction}"; only their message in this turn or a job they scheduled counts`,
      });
    }
  });
});

describe("whose words count", () => {
  it("holds an owner's own message, never another agent's words, the runtime's own entry or a stranger's", () => {
    expect(operatorTextOfRun({ prompt: "use sol", senderIsOwner: true })).toBe("use sol");
    expect(operatorTextOfRun({ prompt: "use sol", senderIsOwner: false })).toBeUndefined();
    expect(
      operatorTextOfRun({
        prompt: "use sol",
        senderIsOwner: true,
        inputProvenance: { kind: "inter_session" } as never,
      }),
    ).toBeUndefined();
    expect(operatorTextOfRun({ prompt: "use sol", senderIsOwner: true, inputSystemEntry: {} })).toBeUndefined();
  });

  it("reads a job as the operator's only from the recorded stamp of their own scheduler", () => {
    expect(cronJobMadeByOperator(job({ id: "a", madeBy: "dashboard", message: "" }) as never)).toBe(true);
    // An agent's cron tool in the operator's chat: the same origin, the turn's sender as creator.
    expect(cronJobMadeByOperator(job({ id: "b", madeBy: "agent", message: "" }) as never)).toBe(false);
    // An unstamped creator records no one, whatever the origin says.
    expect(
      cronJobMadeByOperator({ payload: { kind: "agentTurn", message: "", origin: "operator" } } as never),
    ).toBe(false);
    expect(
      cronJobMadeByOperator({
        createdBy: { provider: "webchat", senderId: "player-one-control-ui" },
        payload: { kind: "agentTurn", message: "", origin: "contact" },
      } as never),
    ).toBe(false);
  });
});
