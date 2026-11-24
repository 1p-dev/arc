/**
 * Two pins on the turn-origin readers (T-inside-rule):
 *
 * - item 16: a followup re-run carries no provenance (`auto-reply/reply/followup-runner.ts`, the
 *   `runEmbeddedPiAgent` call), so its turn is judged by its door alone: it reaches no harness and no paired
 *   computer unless the owner check says it is the operator's;
 * - item 17: a run that resumes a failed turn keeps the turn-start id its persisted message carries
 *   (`turnStartIdForRun`), so the row's start and the transcript's latest turn still agree after a second restart;
 *   a transcript that names none gets a fresh id, which matches nothing, so the next restart reads no origin.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: () => undefined,
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

const { readTurnOrigin } = await import("./turn-origin.js");
const { resolveOperatorDeviceDenial } = await import("./tools/policy/operator-devices.js");
const { turnStartIdForRun } = await import("../sessions/turn-start-transcript.js");

const SESSION = "agent:arc-orch:subagent:a2a-lyra";

/** The facts the followup runner gives `runEmbeddedPiAgent`: no provenance, a user trigger, the queued run's owner facts. */
function followup(owner: { senderIsOwner?: boolean; ownerAuthoritySource?: string; messageChannel?: string }) {
  return readTurnOrigin({ sessionKey: SESSION, trigger: "user", ...owner });
}

describe("a followup re-run with no provenance (item 16)", () => {
  it.each([
    ["no owner facts at all", {}],
    ["not the owner", { senderIsOwner: false, ownerAuthoritySource: "none" }],
    ["owner claimed with no authority source", { senderIsOwner: true, ownerAuthoritySource: "none" }],
    ["a contact on a channel", { senderIsOwner: false, messageChannel: "telegram" }],
  ])("reaches nothing: %s", (_name, owner) => {
    const turn = followup(owner);
    expect(turn.origin).not.toBe("operator");
    expect(resolveOperatorDeviceDenial({ sessionKey: SESSION, origin: turn, byInsideRule: true })).toBeDefined();
  });

  it("control: the operator's own queued message, by the owner check, is the operator's", () => {
    expect(followup({ senderIsOwner: true, ownerAuthoritySource: "connection" }).origin).toBe("operator");
  });
});

const transcriptWith = (id: string | undefined) =>
  JSON.stringify({
    type: "message",
    id: "m1",
    message: { role: "user", content: [{ type: "text", text: "work" }], ...(id ? { playerOneTurnStart: id } : {}) },
  });

describe("the turn-start id of a run (item 17)", () => {
  const mint = () => "minted";

  it("a run that starts a turn mints a new one", () => {
    expect(turnStartIdForRun({ sessionFile: "/t.jsonl" }, { mint, readTail: () => transcriptWith("t-1") })).toBe(
      "minted",
    );
  });

  it("a resumed failed turn keeps the id its persisted message carries, so a second restart still matches", () => {
    expect(
      turnStartIdForRun(
        { resumeFailedTurn: true, sessionFile: "/t.jsonl" },
        { mint, readTail: () => transcriptWith("t-1") },
      ),
    ).toBe("t-1");
  });

  it("a resumed turn whose transcript names none, or will not read, gets a fresh id that matches nothing", () => {
    expect(
      turnStartIdForRun(
        { resumeFailedTurn: true, sessionFile: "/t.jsonl" },
        { mint, readTail: () => transcriptWith(undefined) },
      ),
    ).toBe("minted");
    expect(
      turnStartIdForRun({ resumeFailedTurn: true, sessionFile: "/t.jsonl" }, { mint, readTail: () => undefined }),
    ).toBe("minted");
    expect(turnStartIdForRun({ resumeFailedTurn: true }, { mint, readTail: () => transcriptWith("t-1") })).toBe(
      "minted",
    );
  });

  it("a body that spells the field out is text, not the field", () => {
    const forged = JSON.stringify({
      type: "message",
      id: "m2",
      message: { role: "user", content: [{ type: "text", text: '"playerOneTurnStart":"t-forged"' }] },
    });
    expect(
      turnStartIdForRun({ resumeFailedTurn: true, sessionFile: "/t.jsonl" }, { mint, readTail: () => forged }),
    ).toBe("minted");
  });
});
