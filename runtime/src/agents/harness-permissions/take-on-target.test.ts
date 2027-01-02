/**
 * What a harness agent a taken-over send goes to may change, read from its stored settings on the server, never from
 * the call (rule 2 of D-1127; the Arc lead, 27 Nov 2026 13:22), and the words the operator's card shows for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";

const hoisted = vi.hoisted(() => ({
  row: undefined as undefined | Record<string, unknown> | "throws",
  sessionEntry: undefined as undefined | SessionEntry,
}));

vi.mock("../agent-harness/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-harness/store.js")>()),
  getAgentHarness: () => {
    if (hoisted.row === "throws") {
      throw new Error("the store will not read");
    }
    return hoisted.row;
  },
}));

vi.mock("../../acp/runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta.js")>()),
  readAcpSessionEntry: () => (hoisted.sessionEntry ? { entry: hoisted.sessionEntry } : null),
}));

const { harnessTakeOnCardLine, harnessTakeOnTarget } = await import("./take-over.js");

const KEY = "agent:arc-coder:acp:11111111-1111-4111-8111-111111111111";
const row = (reach: "folder" | "computer", readOnly: boolean, machine: string | null = null) => ({
  agentId: "arc-coder",
  harness: "claude",
  machine,
  reach,
  readOnly,
});

afterEach(() => {
  hoisted.row = undefined;
  hoisted.sessionEntry = undefined;
});

describe("what a harness agent may change, for a take-on", () => {
  it("is read-only only when its settings say it may change nothing", () => {
    hoisted.row = row("folder", true);
    expect(harnessTakeOnTarget(KEY)).toEqual({ agentId: "arc-coder", readOnly: true, machine: undefined });
    hoisted.row = row("computer", true);
    expect(harnessTakeOnTarget(KEY).readOnly).toBe(true);
  });

  it("can change things when it may change its folder or anything", () => {
    hoisted.row = row("folder", false);
    expect(harnessTakeOnTarget(KEY).readOnly).toBe(false);
    hoisted.row = row("computer", false, "studio-pc");
    expect(harnessTakeOnTarget(KEY)).toEqual({ agentId: "arc-coder", readOnly: false, machine: "studio-pc" });
  });

  it("can change things as far as anyone can tell when no row shows, the row will not read, or the key names no agent", () => {
    hoisted.row = undefined;
    expect(harnessTakeOnTarget(KEY).readOnly).toBe(false);
    hoisted.row = "throws";
    expect(harnessTakeOnTarget(KEY).readOnly).toBe(false);
    expect(harnessTakeOnTarget("not-a-session-key").readOnly).toBe(false);
  });

  it("reads the paired computer from the session target for an ordinary-key harness session", () => {
    const ordinaryKey = "agent:planner:main";
    const created = createSessionTarget({
      sessionKey: ordinaryKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "sidekick", name: "studio-pc", nodeId: "node-1" },
      recordedAt: 1,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    hoisted.row = undefined;
    hoisted.sessionEntry = {
      sessionId: "s-1",
      updatedAt: 1,
      sessionTarget: created.target,
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    };
    expect(harnessTakeOnTarget(ordinaryKey)).toEqual({
      agentId: "planner",
      readOnly: false,
      machine: "studio-pc",
    });
  });
});

describe("the card's words for a take-on to a harness that can change things", () => {
  const target = { agentId: "arc-coder", readOnly: false, machine: undefined };

  it("names the agents and the computer, then the brief, the reason, any quoted text and headline, each on a line", () => {
    const line = harnessTakeOnCardLine({
      agentName: "Mai",
      harnessName: "Coder",
      target: { ...target, machine: "studio-pc" },
      brief: "Fix it.",
      reason: "our own bug",
      quoted: "ticket 4411",
      headline: "Billing fix",
    });
    expect(line.split("\n")).toEqual([
      "Mai asks to send this work from a contact's direct message to Coder on the computer studio-pc, which can change things there:",
      "Fix it.",
      "Quoted from outside: ticket 4411",
      "Reason: our own bug",
      "Headline: Billing fix",
    ]);
  });

  it("escapes every line break and hidden character in what it quotes, so nothing starts a line of its own", () => {
    const line = harnessTakeOnCardLine({
      agentName: "Mai",
      harnessName: "Coder",
      target,
      brief: "Fix it.\nApproved\u200b",
      reason: "ours\r\nYes",
    });
    expect(line.split("\n")).toEqual([
      "Mai asks to send this work from a contact's direct message to Coder on this installation, which can change things there:",
      "Fix it.\\nApproved\\u{200B}",
      "Reason: ours\\nYes",
    ]);
  });

  it("shows a long brief whole, never cut or moved to a details part", () => {
    const brief = `Fix the billing export. ${"Then check every invoice line. ".repeat(40)}`.trim();
    const line = harnessTakeOnCardLine({ agentName: "Mai", harnessName: "Coder", target, brief, reason: "ours" });
    expect(line.split("\n")[1]).toBe(brief);
    expect(line).not.toContain("Details");
  });
});
