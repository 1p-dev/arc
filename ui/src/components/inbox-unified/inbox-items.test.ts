import { describe, expect, it } from "vitest";
import { waitingRowOf, historyRowOf } from "@/lib/inbox/inbox-model";
import type { PendingExecApproval } from "@/gateway/execApprovals";
import type { MailboxAlert } from "@/gateway/jobsApi";
import {
  entryAction,
  itemFromApproval,
  itemFromEntry,
  itemFromHistory,
  itemFromMail,
  itemFromReplyAlert,
  splitSections,
  updateWord,
  vaultRequestIdOf,
} from "./inbox-items";

const NOW = Date.parse("2026-12-16T15:00:00Z");
const MIN = 60_000;
const names = (id: string | null | undefined) => (id ? id[0].toUpperCase() + id.slice(1) : undefined);

function req(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    question: `Question ${id}?`,
    status: "pending",
    inboxKind: "question",
    expectReply: true,
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "lumi", sessionKey: "agent:lumi:main", agentName: "Lumi" },
    createdAt: new Date(NOW - 4 * MIN).toISOString(),
    updatedAt: new Date(NOW - 4 * MIN).toISOString(),
    ...extra,
  };
}

describe("Inbox rows", () => {
  it("takes a Vault request's id only from its dedupe key, never from its text", () => {
    expect(vaultRequestIdOf({ dedupeKey: "vault-access:req_123" })).toBe("req_123");
    expect(vaultRequestIdOf({ dedupeKey: "share:abc", question: "vault-access:req_999" })).toBeNull();
    expect(vaultRequestIdOf({ dedupeKey: "vault-access:" })).toBeNull();
    expect(vaultRequestIdOf({ dedupeKey: "vault-access:a b/../c" })).toBeNull();
    expect(vaultRequestIdOf(null)).toBeNull();
  });

  it("draws a pending question and a Vault request as Needs-you rows that need his answer", () => {
    const q = itemFromEntry(waitingRowOf(req("q1"), NOW), NOW);
    expect(q).toMatchObject({ id: "entry:q1", kind: "question", kindWord: "Needs your answer", stateMark: "ask", from: "Lumi", ago: 4 });
    const v = itemFromEntry(waitingRowOf(req("v1", { dedupeKey: "vault-access:r1" }), NOW), NOW);
    expect(v).toMatchObject({ kind: "vault", kindWord: "Needs your answer", stateMark: "ask" });
    expect(splitSections([q, v]).needsYou.map((i) => i.id).sort()).toEqual(["entry:q1", "entry:v1"]);
  });

  it("says where an ask's conversation stands, never just Question", () => {
    const at = (min: number) => new Date(NOW - min * MIN).toISOString();
    const word = (extra: Record<string, unknown>) => {
      const item = itemFromEntry(waitingRowOf(req("s1", extra), NOW), NOW);
      return [item.kindWord, item.stateMark];
    };
    expect(word({})).toEqual(["Needs your answer", "ask"]);
    // He replied two minutes ago and the agent is on it; twenty minutes on with nothing back, it says so.
    expect(word({ replyTurnAt: at(2) })).toEqual(["You replied · working", "working"]);
    expect(word({ replyTurnAt: at(20) })).toEqual(["You replied · no reply yet", undefined]);
    expect(word({ replyTurnAt: at(20), agentRepliedAt: at(1) })).toEqual(["New reply", "new"]);
    expect(word({ conversationState: "replied" })).toEqual(["New reply", "new"]);
    expect(word({ updatedMark: true, replyTurnAt: at(2) })).toEqual(["Updated", undefined]);
  });

  it("carries the entry's tag and a deadline still ahead into the who line, and no deadline gone by", () => {
    const due = new Date(NOW + 90 * MIN);
    const item = itemFromEntry(waitingRowOf(req("t1", { tags: ["kind:question", "release"], deadline: due.toISOString() }), NOW), NOW);
    expect(item.tag).toBe("#release");
    expect(item.due).toBe(`Due ${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`);
    const late = itemFromEntry(waitingRowOf(req("t2", { deadline: new Date(NOW - MIN).toISOString() }), NOW), NOW);
    expect(late.due).toBeUndefined();
    expect(late.tag).toBeUndefined();
  });

  it("puts information and unread notices in Updates, and asks to someone else nowhere in Needs you", () => {
    const info = itemFromEntry(waitingRowOf(req("i1", { inboxKind: "info", expectReply: false }), NOW), NOW);
    const notice = itemFromEntry(waitingRowOf(req("n1", { status: "answered", inboxKind: "notice", noticeUnread: 1 }), NOW), NOW);
    const others = itemFromEntry(waitingRowOf(req("o1", { tags: ["recipient:other"] }), NOW, { forOthers: true }), NOW);
    const { needsYou, updates } = splitSections([info, notice, others]);
    expect(needsYou).toEqual([]);
    expect(updates.map((i) => i.id).sort()).toEqual(["entry:i1", "entry:n1", "entry:o1"]);
    // None of them asks for his answer, so none carries its word or its mark.
    for (const item of updates) {
      expect(item.kindWord).not.toBe("Needs your answer");
      expect(item.stateMark).toBeUndefined();
    }
  });

  it("mixes every kind by time, newest first, with expired approvals and good-news mail in Updates", () => {
    const approval = (id: string, ageMin: number, takeOn = false): PendingExecApproval =>
      ({
        id,
        request: { command: "pnpm install", agentId: "ada", ...(takeOn ? { openCommand: true } : {}) },
        createdAtMs: NOW - ageMin * MIN,
        expiresAtMs: NOW + 10 * MIN,
      }) as PendingExecApproval;
    const mail = (id: string, subject: string, ageMin: number, extra: Partial<MailboxAlert> = {}): MailboxAlert => ({
      id,
      jobId: "job-1",
      fromAgentId: "moss",
      subject,
      bodyPreview: "",
      sentAt: new Date(NOW - ageMin * MIN).toISOString(),
      readBy: [],
      ...extra,
    });
    const items = [
      itemFromEntry(waitingRowOf(req("q1", { createdAt: new Date(NOW - 30 * MIN).toISOString(), updatedAt: new Date(NOW - 30 * MIN).toISOString() }), NOW), NOW),
      itemFromApproval(approval("a1", 11), false, names, NOW),
      itemFromApproval(approval("t1", 19, true), false, names, NOW),
      itemFromApproval(approval("x1", 5), true, names, NOW),
      itemFromMail(mail("m1", "Task failed: roll", 2, { alertKind: "task_failure" }), names, NOW),
      itemFromMail(mail("m2", "Job complete", 1), names, NOW),
      itemFromReplyAlert({ chatId: "agent:pip:main", agentId: "pip", ts: NOW - 3 * MIN }, names, NOW),
    ];
    const { needsYou, updates } = splitSections(items);
    expect(needsYou.map((i) => i.id)).toEqual(["mail:m1", "approval:a1", "approval:t1", "entry:q1"]);
    expect(needsYou.find((i) => i.id === "approval:t1")?.kind).toBe("takeon");
    expect(updates.map((i) => i.id)).toEqual(["mail:m2", "reply:agent:pip:main", "approval:x1"]);
    expect(updates.find((i) => i.id === "approval:x1")?.kindWord).toBe("Expired");
  });

  it("puts a History outcome in the kind's slot", () => {
    const row = historyRowOf(req("h1", { status: "answered", answer: "Ship", answeredAt: new Date(NOW - MIN).toISOString() }), NOW);
    const item = itemFromHistory(row, NOW);
    expect(item.kindWord).toBe(row.outcomeLabel);
    expect(item.kindWord).toMatch(/Answered/);
  });

  it("knows an entry's runnable action prompt", () => {
    expect(entryAction(req("p1", { action: { kind: "open_path", path: "/admin", label: "Open" } }))?.kind).toBe("open_path");
    expect(entryAction(req("p2", { action: { kind: "open_path", path: "//evil", label: "Open" } }))).toBeNull();
    expect(entryAction(req("p3"))).toBeNull();
  });

  it("says what an update is from the entry's own kind and source, never just Info", () => {
    expect(updateWord({ tags: ["kind:reply"] })).toBe("Reply");
    expect(updateWord({ tags: ["kind:notice"], source: { kind: "job" } })).toBe("Job");
    expect(updateWord({ tags: ["kind:info"], source: { kind: "flow" } })).toBe("Flow");
    expect(updateWord({ tags: ["kind:info"], source: { kind: "agent" }, urgency: "urgent" })).toBe("Alert");
    expect(updateWord({ tags: ["kind:notice"], source: { kind: "agent" } })).toBe("Notice");
    expect(updateWord({ tags: ["kind:info"], source: { kind: "agent" } })).toBe("Update");
    const info = itemFromEntry(waitingRowOf(req("i2", { inboxKind: "info", expectReply: false, tags: ["kind:info"] }), NOW), NOW);
    expect(info.kindWord).toBe("Update");
  });

  it("names one agent one way on every kind of row, from the app's own agents", () => {
    const avatarOf = (id: string | null | undefined) => (id ? { id, name: id === "lumi" ? "Lumi Bright" : undefined } : undefined);
    const entry = itemFromEntry(waitingRowOf(req("q9"), NOW), NOW, avatarOf);
    expect(entry.from).toBe("Lumi Bright");
    expect(entry.avatar).toMatchObject({ id: "lumi" });
  });

  it("names a job row for its job, in its project", () => {
    const mail: MailboxAlert = { id: "m9", jobId: "job-9", fromAgentId: "moss", subject: "Three tenants are ready", bodyPreview: "", sentAt: new Date(NOW).toISOString(), readBy: [], inputNeeded: true };
    expect(itemFromMail(mail, names, NOW, { jobTitle: "Weekly tenant roll", projectName: "Ops" })).toMatchObject({ from: "Weekly tenant roll", project: "Ops", kind: "job" });
    expect(itemFromMail(mail, names, NOW).from).toBe("Moss");
  });
});
