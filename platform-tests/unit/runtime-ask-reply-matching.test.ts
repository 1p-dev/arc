/**
 * Characterisation pins for `findOpenAskAwaitingInboundFrom` (chunk 17,
 * series 17c). It had NO test naming it, and it is the function that decides
 * which pending ask an inbound message answers.
 *
 * Getting it wrong is not a crash. It routes a human's reply into the wrong
 * flow run: the campaign that asked gets silence and takes its timeout, while
 * another campaign resumes with an answer to a question it never asked. Every
 * branch below exists because two asks can be outstanding to the same person
 * at once.
 *
 * The subject is `runtime/src/flowdown/runtime/pending-asks.ts`; plugin
 * modules reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createAsk,
  findOpenAskAwaitingInboundFrom,
  markCompleted,
  setStatus,
} from "../../runtime/src/flowdown/runtime/pending-asks.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ask-reply-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

let seq = 0;

function ask(
  resolved: { channel?: string; accountId?: string; address?: string; contactId?: string },
  extra: { goal?: string | null; kind?: "human" | "agent" | "flow"; subject?: string } = {},
) {
  seq += 1;
  return createAsk({
    correlationId: `cor_${seq}`,
    kind: extra.kind ?? "human",
    ownerRunId: `run_${seq}`,
    target: { resolved },
    goal: extra.goal ?? null,
    schema: {},
    idleTimeoutMs: 600_000,
    hardTimeoutMs: 3_600_000,
    metadata: extra.subject === undefined ? null : { subject: extra.subject },
  });
}

const inbound = { channel: "email", address: "her@example.com" };

describe("matching an inbound to an open ask", () => {
  it("matches on channel and address, case- and whitespace-insensitively", () => {
    const open = ask({ channel: "email", address: "Her@Example.com" });
    expect(
      findOpenAskAwaitingInboundFrom({ channel: " EMAIL ", address: "  her@example.com " })
        ?.correlationId,
    ).toBe(open.correlationId);
  });

  it("answers null when nothing is open for that sender", () => {
    ask({ channel: "email", address: "him@example.com" });
    expect(findOpenAskAwaitingInboundFrom(inbound)).toBeNull();
  });

  it("answers null for an empty channel or address rather than matching everything", () => {
    ask({ channel: "email", address: "her@example.com" });
    expect(findOpenAskAwaitingInboundFrom({ channel: "  ", address: "her@example.com" })).toBeNull();
    expect(findOpenAskAwaitingInboundFrom({ channel: "email", address: "  " })).toBeNull();
  });

  it("ignores asks on another channel", () => {
    ask({ channel: "telegram", address: "her@example.com" });
    expect(findOpenAskAwaitingInboundFrom(inbound)).toBeNull();
  });

  it("only considers human asks", () => {
    // agent and flow asks are resolved by correlation id, never by an inbound.
    ask({ channel: "email", address: "her@example.com" }, { kind: "agent" });
    ask({ channel: "email", address: "her@example.com" }, { kind: "flow" });
    expect(findOpenAskAwaitingInboundFrom(inbound)).toBeNull();
  });

  it("skips an ask whose target was never resolved", () => {
    ask({});
    expect(findOpenAskAwaitingInboundFrom(inbound)).toBeNull();
  });

  it("stops matching once the ask reaches a terminal status", () => {
    const open = ask({ channel: "email", address: "her@example.com" });
    expect(findOpenAskAwaitingInboundFrom(inbound)?.correlationId).toBe(open.correlationId);
    markCompleted(open.correlationId, { answer: "yes" });
    expect(findOpenAskAwaitingInboundFrom(inbound)).toBeNull();
  });

  it("still matches a non-terminal status like in_conversation", () => {
    // The set is a NOT IN of the four terminal statuses, so anything mid-flight
    // remains answerable -- which is what lets a follow-up reply land.
    const open = ask({ channel: "email", address: "her@example.com" });
    setStatus(open.correlationId, "in_conversation");
    expect(findOpenAskAwaitingInboundFrom(inbound)?.correlationId).toBe(open.correlationId);
  });
});

describe("the accountId rule is asymmetric on purpose", () => {
  it("matches when either side leaves the account unset", () => {
    const noAccountOnAsk = ask({ channel: "email", address: "her@example.com" });
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, accountId: "acct-1" })?.correlationId,
    ).toBe(noAccountOnAsk.correlationId);
    markCompleted(noAccountOnAsk.correlationId, {});

    const accountOnAsk = ask({
      channel: "email",
      accountId: "acct-1",
      address: "her@example.com",
    });
    expect(findOpenAskAwaitingInboundFrom(inbound)?.correlationId).toBe(
      accountOnAsk.correlationId,
    );
  });

  it("refuses only when both sides name an account and they differ", () => {
    ask({ channel: "email", accountId: "acct-1", address: "her@example.com" });
    expect(findOpenAskAwaitingInboundFrom({ ...inbound, accountId: "acct-2" })).toBeNull();
  });
});

describe("a contact replying from another of their addresses", () => {
  it("matches by contactId when the address does not match", () => {
    const open = ask({ channel: "email", address: "work@example.com", contactId: "con_1" });
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, contactId: "con_1" })?.correlationId,
    ).toBe(open.correlationId);
  });

  it("does not match a different contact, even on the same channel", () => {
    ask({ channel: "email", address: "work@example.com", contactId: "con_1" });
    expect(findOpenAskAwaitingInboundFrom({ ...inbound, contactId: "con_2" })).toBeNull();
  });

  it("needs the contactId on BOTH sides", () => {
    // Control: an ask with no resolved contactId must not match an inbound that
    // carries one, or every contact-tagged inbound would claim every ask.
    ask({ channel: "email", address: "work@example.com" });
    expect(findOpenAskAwaitingInboundFrom({ ...inbound, contactId: "con_1" })).toBeNull();
  });
});

describe("two asks to the same person", () => {
  it("gives the reply to the oldest when nothing disambiguates", () => {
    const first = ask({ channel: "email", address: "her@example.com" });
    ask({ channel: "email", address: "her@example.com" });
    expect(findOpenAskAwaitingInboundFrom(inbound)?.correlationId).toBe(first.correlationId);
  });

  it("uses a bracketed thread code in the body to pick the right one", () => {
    const first = ask({ channel: "email", address: "her@example.com" }, { goal: "Quote [FL1001]?" });
    const second = ask(
      { channel: "email", address: "her@example.com" },
      { goal: "Invoice [FL2483]?" },
    );
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "Yes -- re: [FL2483] we agree" })
        ?.correlationId,
    ).toBe(second.correlationId);
    // Control: the same two asks without a code still go oldest-first.
    expect(findOpenAskAwaitingInboundFrom(inbound)?.correlationId).toBe(first.correlationId);
  });

  it("reads the code from the subject when the body carries none", () => {
    ask({ channel: "email", address: "her@example.com" }, { goal: "Quote [FL1001]?" });
    const second = ask(
      { channel: "email", address: "her@example.com" },
      { goal: "Invoice [FL2483]?" },
    );
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "no code here", subject: "Re: [FL2483]" })
        ?.correlationId,
    ).toBe(second.correlationId);
  });

  it("prefers the body's code over the subject's when they disagree", () => {
    const first = ask({ channel: "email", address: "her@example.com" }, { goal: "A [FL1001]" });
    ask({ channel: "email", address: "her@example.com" }, { goal: "B [FL2483]" });
    expect(
      findOpenAskAwaitingInboundFrom({
        ...inbound,
        text: "quoting [FL1001]",
        subject: "Re: [FL2483]",
      })?.correlationId,
    ).toBe(first.correlationId);
  });

  it("matches the ask's code case-insensitively", () => {
    ask({ channel: "email", address: "her@example.com" }, { goal: "A [FL1001]" });
    const second = ask({ channel: "email", address: "her@example.com" }, { goal: "b [fl2483]" });
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "re [FL2483]" })?.correlationId,
    ).toBe(second.correlationId);
  });

  it("finds the ask's code in its metadata subject when the goal has none", () => {
    ask({ channel: "email", address: "her@example.com" }, { goal: "no code" });
    const second = ask(
      { channel: "email", address: "her@example.com" },
      { goal: "still no code", subject: "Quote [FL2483]" },
    );
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "re [FL2483]" })?.correlationId,
    ).toBe(second.correlationId);
  });

  it("falls back to oldest-wins when the inbound's code matches no open ask", () => {
    const first = ask({ channel: "email", address: "her@example.com" }, { goal: "A [FL1001]" });
    ask({ channel: "email", address: "her@example.com" }, { goal: "B [FL2483]" });
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "re [FL9999]" })?.correlationId,
    ).toBe(first.correlationId);
  });

  it("ignores the code entirely when only one ask is open", () => {
    // The disambiguation branch is gated on candidates.length > 1, so a sole
    // ask answers a reply whose code belongs to something else.
    const only = ask({ channel: "email", address: "her@example.com" }, { goal: "A [FL1001]" });
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "re [FL9999]" })?.correlationId,
    ).toBe(only.correlationId);
  });

  it("only treats a bracketed 2-5 letters + 2-6 digits token as a code", () => {
    const first = ask({ channel: "email", address: "her@example.com" }, { goal: "A [FL1001]" });
    ask({ channel: "email", address: "her@example.com" }, { goal: "B [X1]" });
    // "[X1]" is not a code, so the second ask can never be selected by one and
    // the inbound's own "[1234]" is not a code either: oldest wins.
    expect(
      findOpenAskAwaitingInboundFrom({ ...inbound, text: "re [1234]" })?.correlationId,
    ).toBe(first.correlationId);
  });
});
