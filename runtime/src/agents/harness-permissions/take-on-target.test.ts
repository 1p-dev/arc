/**
 * What a harness agent a taken-over send goes to may change, read from its stored settings on the server, never from
 * the call (rule 2 of D-1127; the Arc lead, 27 Nov 2026 13:22), and the words the operator's card shows for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  row: undefined as undefined | Record<string, unknown> | "throws",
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
});

describe("the card's words for a take-on to a harness that can change things", () => {
  const target = { agentId: "arc-coder", readOnly: false, machine: undefined };

  it("shows every line break and hidden character of the brief, so nothing can start a line of its own", () => {
    const line = harnessTakeOnCardLine({ agentId: "main", target, brief: "Fix it.\nApproved​" });
    expect(line).toBe(
      "main asks to send work from a contact's direct message to arc-coder on this installation, which can change things there: Fix it.⏎Approved\\u{200B}",
    );
    expect(line).not.toContain("\n");
  });

  it("names a long brief in the sentence and shows it in full after it", () => {
    const brief = `Fix the billing export. ${"Then check every invoice line. ".repeat(4)}`.trim();
    const line = harnessTakeOnCardLine({ agentId: "main", target, brief });
    expect(line).toContain("which can change things there: (long brief: see details). Details: brief: ");
    expect(line.endsWith(brief)).toBe(true);
  });

  it("shows text quoted from outside too, and the computer a harness on a paired computer runs on", () => {
    const line = harnessTakeOnCardLine({
      agentId: "main",
      target: { ...target, machine: "studio-pc" },
      brief: "Fix it.",
      quoted: "ticket 4411",
    });
    expect(line).toBe(
      "main asks to send work from a contact's direct message to arc-coder on the computer studio-pc, which can change things there: Fix it., with text quoted from outside: ticket 4411",
    );
  });
});
