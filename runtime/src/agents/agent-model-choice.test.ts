import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The one gate for an agent's choice of a model outside routing
 * (agent-model-choice.ts): the switch first, then an instruction the operator
 * is RECORDED as writing that names the model, checked, never taken on trust.
 * The routing store is real.
 */

const { resolveAgentModelChoice } = await import("./agent-model-choice.js");
const { holdRunOperatorText, operatorTextOfRun } = await import("./run-operator-text.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } =
  await import("./routing/store.js");

const RUN = "run-agent-choice";
const SESSION = "agent:main:chat-choice";
const sol = { provider: "openai", model: "gpt-6-sol", names: ["GPT-6 Sol"], routable: false };
const caller = { runId: RUN, sessionKey: SESSION };

let root: string;
let release: () => void = () => {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-model-choice-"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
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

  it("asks on a job, a directive, a pin, an instruction file or a workspace file: none carries a record that the operator wrote it", async () => {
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
        notTold: `Player One keeps no record that the operator wrote "${instruction}"; only their own message in this turn counts`,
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
