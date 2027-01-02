import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pinTimeZone } from "@/components/apps/arc-live.test-helpers";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import { waitingRowOf, historyRowOf, type InboxRequest } from "@/lib/inbox/inbox-model";
import type { PendingExecApproval } from "@/gateway/execApprovals";
import type { MailboxAlert } from "@/gateway/jobsApi";
import {
  entryAction,
  itemFromApproval,
  itemFromEntry,
  itemFromHeldQueue,
  itemFromHistory,
  itemFromMail,
  itemFromReplyAlert,
  itemFromShareRequest,
  replyAlertDetails,
  REPLY_PREVIEW_MAX_CHARS,
  splitSections,
  updateWord,
  vaultRequestIdOf,
  vaultRowTitle,
  whenLabel,
} from "./inbox-items";

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<"accessPending" | "capabilityPending" | "accessApprovedHistory" | "capabilityDeniedHistory", InboxRequest>;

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
  it("recognises a Vault request only from vaultRequest (kind + valid id), never from dedupeKey, text, or action.path", () => {
    expect(vaultRequestIdOf(VAULT_FIXTURES.accessPending)).toEqual({ kind: "access", id: "vreq-access-1" });
    expect(vaultRequestIdOf(VAULT_FIXTURES.capabilityPending)).toEqual({ kind: "capability", id: "vreq-cap-1" });
    expect(vaultRequestIdOf({ dedupeKey: "vault-access:req_123" })).toBeNull();
    expect(vaultRequestIdOf({ dedupeKey: "vault-capability:cap_1" })).toBeNull();
    expect(vaultRequestIdOf({ action: { kind: "open_path", path: "/manage/vault?request=r1" } })).toBeNull();
    expect(vaultRequestIdOf({ vaultRequest: { kind: "access", id: "" } })).toBeNull();
    expect(vaultRequestIdOf({ vaultRequest: { kind: "access", id: "a b/../c" } })).toBeNull();
    expect(vaultRequestIdOf({ vaultRequest: { kind: "other", id: "req_1" } })).toBeNull();
    expect(vaultRequestIdOf(null)).toBeNull();
  });

  it("draws pending access and capability Vault requests from the shared server fixture as clean Needs-you rows, and formats expired and History rows", () => {
    pinTimeZone("Europe/Malta");
    const q = itemFromEntry(waitingRowOf(req("q1"), NOW), NOW);
    expect(q).toMatchObject({ id: "entry:q1", kind: "question", kindWord: "Needs your answer", stateMark: "ask", from: "Lumi", ago: 4 });

    const access = itemFromEntry(waitingRowOf(VAULT_FIXTURES.accessPending, NOW), NOW, undefined, "pending");
    const cap = itemFromEntry(waitingRowOf(VAULT_FIXTURES.capabilityPending, NOW), NOW, undefined, "pending");
    expect(access).toMatchObject({
      kind: "vault",
      kindWord: "Needs your answer",
      stateMark: "ask",
      title: "worker-a is asking to let worker-a in “Billing” use “Stripe key” for call the billing API.",
      preview: "Approve or deny it in the Vault.",
    });
    expect(access.title).not.toContain("https://");
    expect(access.preview).not.toContain("{");

    expect(cap).toMatchObject({
      kind: "vault",
      kindWord: "Needs your answer",
      stateMark: "ask",
      title: "worker-a is asking for Process inspection in “Billing” (Reads another process's /proc entry).",
      preview: "Approve or deny it in the Vault.",
    });
    expect(cap.title).not.toContain("https://");
    expect(cap.preview).not.toContain("{");

    expect(splitSections([q, access, cap]).needsYou.map((i) => i.id).sort()).toEqual([
      "entry:op-vault-access-1",
      "entry:op-vault-cap-1",
      "entry:q1",
    ]);

    // Expired access and capability rows move to Updates with "Expired" and the expired line.
    const expiredAccess = itemFromEntry(waitingRowOf(VAULT_FIXTURES.accessPending, NOW), NOW, undefined, "expired");
    const expiredCap = itemFromEntry(waitingRowOf(VAULT_FIXTURES.capabilityPending, NOW), NOW, undefined, "expired");
    expect(expiredAccess).toMatchObject({ kindWord: "Expired", preview: "It expired before anyone decided it." });
    expect(expiredCap).toMatchObject({ kindWord: "Expired", preview: "It expired before anyone decided it." });
    expect(splitSections([expiredAccess, expiredCap]).needsYou).toEqual([]);

    // The CTA sentence is stripped only at the end of the text, never in the middle.
    const middleCta = "Please approve or deny this request in Arc: https://arc.example.test/x was mentioned earlier.";
    expect(vaultRowTitle(middleCta)).toBe(middleCta);

    // Decided History rows show Approved/Denied + you, 09:42 and stripped title.
    const histApproved = itemFromHistory(historyRowOf(VAULT_FIXTURES.accessApprovedHistory, NOW), NOW);
    const histDenied = itemFromHistory(historyRowOf(VAULT_FIXTURES.capabilityDeniedHistory, NOW), NOW);
    expect(histApproved).toMatchObject({
      kind: "vault",
      kindWord: "Approved",
      preview: "you, 09:42",
      title: "worker-a is asking to let worker-a in “Billing” use “Stripe key” for call the billing API.",
    });
    expect(histDenied).toMatchObject({
      kind: "vault",
      kindWord: "Denied",
      preview: "you, 09:42",
      title: "worker-a is asking for Process inspection in “Billing” (Reads another process's /proc entry).",
    });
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
    // As toRequest sends an entry revised in place: `updated: true`. Its own mark, so the pick-one line counts it.
    const updated = word({ updated: true, replyTurnAt: at(2) });
    expect(updated[0]).toMatch(/^Updated /);
    expect(updated[1]).toBe("updated");
  });

  it("carries the entry's tag and deadline into the who line, saying Was due once it has passed", () => {
    // Local times, so the test reads the same in every time zone.
    const now = new Date(2026, 11, 16, 15, 0).getTime();
    const due = new Date(2026, 11, 16, 16, 30).toISOString();
    const item = itemFromEntry(waitingRowOf(req("t1", { tags: ["kind:question", "release"], deadline: due }), now), now);
    expect(item.tag).toBe("#release");
    expect(item.due).toBe("Due 16:30");
    const late = itemFromEntry(waitingRowOf(req("t2", { deadline: new Date(now - MIN).toISOString() }), now), now);
    expect(late.due).toBe("Was due 14:59");
    expect(late.tag).toBeUndefined();
    const yesterdayLate = itemFromEntry(
      waitingRowOf(req("t3", { deadline: new Date(2026, 11, 15, 23, 50).toISOString() }), now),
      now,
    );
    expect(yesterdayLate.due).toBe("Was due yesterday 23:50");
    // A cached row whose deadline was still ahead when built also flips to Was due once the clock passes it.
    const cachedRow = waitingRowOf(req("t4", { deadline: due }), now);
    expect(itemFromEntry(cachedRow, new Date(2026, 11, 16, 16, 35).getTime()).due).toBe("Was due 16:30");
    const noDue = itemFromEntry(waitingRowOf(req("t5"), now), now);
    expect(noDue.due).toBeUndefined();
  });

  it("never says Was due on settled entries still in the Waiting list, while keeping a future deadline as on base", () => {
    const now = new Date(2026, 11, 16, 15, 0).getTime();
    const pastDue = new Date(now - MIN).toISOString();
    const futureDue = new Date(2026, 11, 16, 16, 30).toISOString();
    const later = new Date(2026, 11, 16, 16, 35).getTime();
    const answeredAt = new Date(now - 2 * MIN).toISOString();

    // 1. Answered with answer not delivered ("Reply not sent").
    const notDeliveredPast = itemFromEntry(
      waitingRowOf(
        req("nd-past", { status: "answered", answer: "Merge", answeredAt, conversationState: "not_delivered", deadline: pastDue }),
        now,
      ),
      now,
    );
    expect(notDeliveredPast.kindWord).toBe("Reply not sent");
    expect(notDeliveredPast.due).toBeUndefined();

    const notDeliveredFutureRow = waitingRowOf(
      req("nd-future", { status: "answered", answer: "Merge", answeredAt, conversationState: "not_delivered", deadline: futureDue }),
      now,
    );
    expect(itemFromEntry(notDeliveredFutureRow, now).due).toBe("Due 16:30");
    expect(itemFromEntry(notDeliveredFutureRow, later).due).toBeUndefined();

    // 2. Settled row still listed in Waiting because it is unread (noticeUnread).
    const unreadSettledPast = itemFromEntry(
      waitingRowOf(req("nu-past", { status: "answered", answer: "Merge", answeredAt, noticeUnread: 1, deadline: pastDue }), now),
      now,
    );
    expect(unreadSettledPast.due).toBeUndefined();

    const unreadSettledFutureRow = waitingRowOf(
      req("nu-future", { status: "answered", answer: "Merge", answeredAt, noticeUnread: 1, deadline: futureDue }),
      now,
    );
    expect(itemFromEntry(unreadSettledFutureRow, now).due).toBe("Due 16:30");
    expect(itemFromEntry(unreadSettledFutureRow, later).due).toBeUndefined();
  });

  it("says tomorrow for a deadline past midnight, never a bare clock that reads like one earlier today", () => {
    const now = new Date(2026, 11, 17, 23, 30).getTime();
    const row = (id: string, deadline: Date) => itemFromEntry(waitingRowOf(req(id, { deadline: deadline.toISOString() }), now), now);
    expect(row("d1", new Date(2026, 11, 18, 0, 15)).due).toBe("Due tomorrow 00:15");
    expect(row("d2", new Date(2026, 11, 17, 23, 50)).due).toBe("Due 23:50");
    expect(row("d3", new Date(2026, 11, 21, 9, 31)).due).toBe("Due Mon 09:31");
    expect(row("d4", new Date(2026, 11, 28, 9, 0)).due).toBe("Due 28 Dec");
  });

  it("gives Updated the time of the agent's change", () => {
    const now = new Date(2026, 11, 17, 11, 0).getTime();
    const updated = (at: Date) =>
      itemFromEntry(waitingRowOf(req("u1", { updated: true, updatedAt: at.toISOString(), createdAt: new Date(2026, 11, 16, 21, 46).toISOString() }), now), now);
    expect(updated(new Date(2026, 11, 17, 10, 46)).kindWord).toBe("Updated 10:46");
    expect(updated(new Date(2026, 11, 16, 21, 56)).kindWord).toBe("Updated yesterday 21:56");
    expect(updated(new Date(2026, 11, 17, 10, 46)).stateMark).toBe("updated");
  });

  it("reads the server's own mark: an edited entry as the runtime sends it says Updated with its time", () => {
    // `toRequest` sends `updated: true` and never `updatedMark` (that is the stored column's name).
    const now = new Date(2026, 11, 17, 15, 0).getTime();
    const item = itemFromEntry(
      waitingRowOf(req("w1", { updated: true, updatedAt: new Date(2026, 11, 17, 14, 57).toISOString(), createdAt: new Date(2026, 11, 17, 14, 50).toISOString() }), now),
      now,
    );
    expect(item.kindWord).toBe("Updated 14:57");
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

  it("starts Vault requests, approvals, take-on cards, share joins and held alerts unread and clears unread once clicked locally", () => {
    const approval = { id: "a1", request: { command: "pnpm install", agentId: "ada" }, createdAtMs: NOW, expiresAtMs: NOW + 10 * MIN } as PendingExecApproval;
    const takeOn = { id: "t1", request: { command: "Run task", agentId: "ada", openCommand: true }, createdAtMs: NOW, expiresAtMs: NOW + 10 * MIN } as PendingExecApproval;
    expect(itemFromApproval(approval, false, names, NOW).unread).toBe(true);
    expect(itemFromApproval(approval, false, names, NOW, undefined, true).unread).toBe(false);
    expect(itemFromApproval(takeOn, false, names, NOW).unread).toBe(true);
    expect(itemFromApproval(takeOn, false, names, NOW, undefined, true).unread).toBe(false);
    expect(itemFromApproval(approval, true, names, NOW).unread).not.toBe(true);

    const join = { requestId: "r1", displayName: "Kim", shareName: "Lease", createdAt: NOW } as Parameters<typeof itemFromShareRequest>[0];
    expect(itemFromShareRequest(join, NOW).unread).toBe(true);
    expect(itemFromShareRequest(join, NOW, true).unread).toBe(false);

    // New Vault requests carry `unread: true` from the server; legacy pending rows without `readAt` also show unread
    // until stamped `readAt`, while server `unread: true` ("Mark unread") always wins.
    for (const pending of [VAULT_FIXTURES.accessPending, VAULT_FIXTURES.capabilityPending]) {
      expect(pending.unread).toBe(true);
      const freshRow = waitingRowOf(pending, NOW);
      expect(itemFromEntry(freshRow, NOW, undefined, "pending").unread).toBe(true);
      const legacyRow = waitingRowOf({ ...pending, unread: false }, NOW);
      expect(itemFromEntry(legacyRow, NOW, undefined, "pending").unread).toBe(true);
      expect(itemFromEntry(legacyRow, NOW).unread).toBe(true);
      expect(itemFromEntry(legacyRow, NOW, undefined, "settled").unread).toBe(false);
      expect(itemFromEntry(legacyRow, NOW, undefined, "expired").unread).toBe(false);
      // Server `readAt` with `unread: false` marks a waiting Vault request read across devices.
      const serverReadRow = waitingRowOf({ ...pending, unread: false, readAt: "2026-12-16T14:59:00Z" }, NOW);
      expect(itemFromEntry(serverReadRow, NOW, undefined, "pending").unread).toBe(false);
      // Server `unread: true` ("Mark unread") overrides `readAt`.
      const markedUnreadRow = waitingRowOf({ ...pending, unread: true, readAt: "2026-12-16T14:59:00Z" }, NOW);
      expect(itemFromEntry(markedUnreadRow, NOW, undefined, "pending").unread).toBe(true);
    }

    // A question follows the server.
    expect(itemFromEntry(waitingRowOf(req("q1", { unread: false }), NOW), NOW).unread).toBe(false);
    expect(itemFromEntry(waitingRowOf(req("q2", { unread: true }), NOW), NOW).unread).toBe(true);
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

  it("names a reply's chat and shows its first line", () => {
    const named = itemFromReplyAlert(
      { chatId: "agent:mai:aa:1", agentId: "mai", ts: NOW, chatTitle: "ARC Local", preview: "That's open now: a new planning session" },
      names,
      NOW,
    );
    expect(named.title).toBe("Mai replied in ARC Local");
    expect(named.preview).toBe("That's open now: a new planning session");
    expect(named.from).toBe("Mai");

    // No title: the agent's name only. No text: no preview line.
    const bare = itemFromReplyAlert({ chatId: "agent:mai:aa:2", agentId: "mai", ts: NOW }, names, NOW);
    expect(bare.title).toBe("Mai replied");
    expect(bare.preview).toBe("");
  });

  it("reads a reply row's chat name and first line from the chat's catalogue row", () => {
    expect(replyAlertDetails({ title: "ARC Local", lastText: "\n  First line here.\nSecond line." })).toEqual({
      chatTitle: "ARC Local",
      preview: "First line here.",
    });
    // Plain words: a link keeps its text, marks go.
    expect(replyAlertDetails({ title: "ARC Local", lastText: "## **Done**: see [the plan](/chat/x) and `run.sh`" }).preview).toBe(
      "Done: see the plan and run.sh",
    );
    expect(replyAlertDetails({ title: "X", lastText: "- Set run_notice and ~~old~~ *new*" }).preview).toBe("Set run_notice and old new");
    expect(replyAlertDetails({ title: "X", lastText: "Keep [*] and 2 * 3 as written" }).preview).toBe("Keep [*] and 2 * 3 as written");
    // The sidebar's name: a pin label when there is no title; no name for a raw key, a blank or the new-chat default.
    expect(replyAlertDetails({ title: null, pinLabel: "Pinned name", lastText: "Hi" }).chatTitle).toBe("Pinned name");
    expect(replyAlertDetails({ title: "agent:mai:aa:1", lastText: "Hi" })).toEqual({ preview: "Hi" });
    expect(replyAlertDetails({ title: "  ", lastText: "Hi" })).toEqual({ preview: "Hi" });
    expect(replyAlertDetails({ title: NEW_CHAT_TITLE, lastText: "Hi" })).toEqual({ preview: "Hi" });
    // No text, or text that cleans to nothing: no preview.
    expect(replyAlertDetails({ title: "ARC Local", lastText: null })).toEqual({ chatTitle: "ARC Local" });
    expect(replyAlertDetails({ title: "ARC Local", lastText: "  \n\n " })).toEqual({ chatTitle: "ARC Local" });
    expect(replyAlertDetails(null)).toEqual({});
    // A long first line is capped.
    const long = replyAlertDetails({ title: "X", lastText: "word ".repeat(100) }).preview ?? "";
    expect(long.length).toBeLessThanOrEqual(REPLY_PREVIEW_MAX_CHARS);
    expect(long.endsWith("…")).toBe(true);
  });

  it("cleans a huge unclosed-bracket reply line quickly", () => {
    const started = performance.now();
    const details = replyAlertDetails({ title: "X", lastText: "[".repeat(200_000) });
    expect(performance.now() - started).toBeLessThan(500);
    expect((details.preview ?? "").length).toBeLessThanOrEqual(REPLY_PREVIEW_MAX_CHARS);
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

  it("places a held failed queue item under Updates with the real chat title and no em dashes", () => {
    const held = itemFromHeldQueue(
      {
        sessionKey: "agent:main:aa:arc-1p",
        agentId: "main",
        chatTitle: "Arc 1p",
        projectId: "proj-1p",
        projectName: "Player One",
        heldCount: 1,
        deliveryIssue: "Workspace attachment is not valid audio",
        hasAttachments: true,
        updatedAt: NOW - 2 * MIN,
      },
      (id) => (id === "main" ? "Mai" : undefined),
      NOW,
    );
    expect(held).toMatchObject({
      id: "held:agent:main:aa:arc-1p",
      kind: "held",
      kindWord: "Held",
      stateMark: "held",
      from: "Mai",
      project: "Player One",
      title: "Message held in Arc 1p",
      preview: "Couldn’t send: the audio file couldn’t be read",
      ago: 2,
      unread: true,
    });
    expect(held.preview).not.toContain("—");
    const { needsYou, updates } = splitSections([held]);
    expect(needsYou).toEqual([]);
    expect(updates.map((i) => i.id)).toEqual(["held:agent:main:aa:arc-1p"]);
  });

  it("labels a not_delivered entry as Reply not sent with the held mark, while a waiting retry stays working", () => {
    const notDeliveredRow = waitingRowOf(
      {
        id: "req-nd",
        question: "Approve the Q3 travel budget?",
        status: "pending",
        expectReply: true,
        replyTurnAt: new Date(NOW - 20 * MIN).toISOString(),
        conversationState: "not_delivered",
        createdAt: new Date(NOW - 30 * MIN).toISOString(),
      },
      NOW,
    );
    const ndItem = itemFromEntry(notDeliveredRow, NOW);
    expect(ndItem.kindWord).toBe("Reply not sent");
    expect(ndItem.stateMark).toBe("held");

    const waitingRow = waitingRowOf(
      {
        id: "req-wait",
        question: "Approve the Q3 travel budget?",
        status: "pending",
        expectReply: true,
        replyTurnAt: new Date(NOW - 20 * MIN).toISOString(),
        conversationState: "answering",
        nextAttemptAt: new Date(NOW + 10 * MIN).toISOString(),
        createdAt: new Date(NOW - 30 * MIN).toISOString(),
      },
      NOW,
    );
    const waitItem = itemFromEntry(waitingRow, NOW);
    expect(waitItem.kindWord).toBe("You replied · waiting");
    expect(waitItem.stateMark).toBeUndefined();

    // A settled entry whose answer failed late stays in Needs you as "Reply not sent".
    const settledHeldRow = waitingRowOf(
      {
        id: "req-settled-nd",
        question: "Approve the Q3 travel budget?",
        status: "answered",
        answer: "Approve",
        answeredAt: new Date(NOW - 5 * MIN).toISOString(),
        expectReply: true,
        conversationState: "not_delivered",
        createdAt: new Date(NOW - 30 * MIN).toISOString(),
      },
      NOW,
    );
    const settledItem = itemFromEntry(settledHeldRow, NOW);
    expect(settledItem.kindWord).toBe("Reply not sent");
    expect(settledItem.stateMark).toBe("held");
    expect(splitSections([settledItem]).needsYou.map((i) => i.id)).toEqual(["entry:req-settled-nd"]);

    const historyHeldItem = itemFromHistory(
      historyRowOf(
        {
          id: "req-hist-nd",
          question: "Approve the Q3 travel budget?",
          status: "answered",
          answer: "Approve",
          answeredAt: new Date(NOW - 5 * MIN).toISOString(),
          conversationState: "not_delivered",
          createdAt: new Date(NOW - 30 * MIN).toISOString(),
        },
        NOW,
      ),
      NOW,
    );
    expect(historyHeldItem.kindWord).toBe("Reply not sent");
    expect(historyHeldItem.stateMark).toBe("held");
  });
});

describe("A row's times, by the calendar day", () => {
  const at = (day: number, hours: number, minutes: number) => new Date(2026, 11, day, hours, minutes).getTime();

  it("crosses midnight both ways: tomorrow and yesterday, never a bare clock for another day", () => {
    expect(whenLabel(at(18, 0, 15), at(17, 23, 30))).toBe("tomorrow 00:15");
    expect(whenLabel(at(17, 23, 50), at(17, 23, 30))).toBe("23:50");
    expect(whenLabel(at(18, 23, 50), at(18, 0, 10))).toBe("23:50");
    expect(whenLabel(at(17, 23, 50), at(18, 0, 10))).toBe("yesterday 23:50");
  });

  it("names the weekday within the week either side, and the date further out", () => {
    // Thursday 17 Dec 2026.
    const now = at(17, 11, 0);
    expect(whenLabel(at(21, 9, 31), now)).toBe("Mon 09:31");
    expect(whenLabel(at(15, 8, 5), now)).toBe("Tue 08:05");
    expect(whenLabel(at(24, 9, 0), now)).toBe("24 Dec");
    expect(whenLabel(at(10, 9, 0), now)).toBe("10 Dec");
  });
});
