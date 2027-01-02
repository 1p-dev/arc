import { describe, expect, it } from "vitest";
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import { entryNeedsYou, itemFromEntry, splitSections } from "@/components/inbox-unified/inbox-items";
import { convertToThreadMessages } from "@/lib/message-converter";
import { answeredRunIds, entryOfferOf, entryThreadRows } from "./inbox-entry-thread";
import { conversationStateOf, waitingRowOf } from "./inbox-model";

const NOW = Date.parse("2026-12-29T10:05:00.000Z");

function req(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    question: `Question ${id}?`,
    status: "pending",
    inboxKind: "question",
    expectReply: true,
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "alpha", sessionKey: "agent:alpha:main", agentName: "Alpha" },
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    ...extra,
  };
}

describe("Inbox list and entry refusal states", () => {
  it("shows Couldn't answer with the warning mark in Needs you without altering unread state or kind", () => {
    const refusedRow = waitingRowOf(
      req("ref-1", {
        replyTurnAt: "2026-12-29T10:01:00.000Z",
        conversationState: "refused",
      }),
      NOW,
    );
    expect(refusedRow.state).toBe("refused");
    expect(refusedRow.stateLabel).toBe("Couldn't answer");
    expect(refusedRow.unread).toBe(false);

    const item = itemFromEntry(refusedRow, NOW);
    expect(item.kind).toBe("question");
    expect(item.kindWord).toBe("Couldn't answer");
    expect(item.stateMark).toBe("held");
    expect(splitSections([item]).needsYou.map((x) => x.id)).toEqual(["entry:ref-1"]);

    // Notice/info entries whose reply was refused match the open entry and surface under Needs you too.
    const infoRefused = waitingRowOf(
      req("ref-info", {
        expectReply: false,
        inboxKind: "info",
        tags: ["kind:notice"],
        replyTurnAt: "2026-12-29T10:01:00.000Z",
        conversationState: "refused",
      }),
      NOW,
    );
    expect(infoRefused.state).toBe("refused");
    expect(itemFromEntry(infoRefused, NOW)).toMatchObject({ kindWord: "Couldn't answer", stateMark: "held" });
    expect(splitSections([itemFromEntry(infoRefused, NOW)]).needsYou.map((x) => x.id)).toEqual(["entry:ref-info"]);

    // Settled rows with a stale refused state stay out of Needs you and never read as refused.
    const settledWithRefused = waitingRowOf(
      req("ref-settled", {
        status: "answered",
        answer: "Ship it",
        answeredAt: "2026-12-29T10:02:00.000Z",
        replyTurnAt: "2026-12-29T10:01:00.000Z",
        conversationState: "refused",
        unread: true,
      }),
      NOW,
    );
    expect(settledWithRefused.state).not.toBe("refused");
    expect(entryNeedsYou({ ...settledWithRefused, state: "refused" })).toBe(false);
    expect(splitSections([itemFromEntry(settledWithRefused, NOW)]).needsYou).toEqual([]);
  });

  it("keeps held and outage-waiting replies unchanged and clears back to Replied once answered", () => {
    expect(
      conversationStateOf(
        req("held", { replyTurnAt: "2026-12-29T10:01:00.000Z", conversationState: "not_delivered" }),
        NOW,
      ),
    ).toBe("not_delivered");
    const waiting = waitingRowOf(
      req("outage", {
        replyTurnAt: "2026-12-29T10:01:00.000Z",
        conversationState: "answering",
        nextAttemptAt: "2026-12-29T10:10:00.000Z",
      }),
      NOW,
    );
    expect(waiting.state).toBe("answering");
    expect(itemFromEntry(waiting, NOW).kindWord).toBe("You replied · waiting");

    const answered = waitingRowOf(
      req("fixed", {
        replyTurnAt: "2026-12-29T10:01:00.000Z",
        agentRepliedAt: "2026-12-29T10:03:00.000Z",
        conversationState: "replied",
      }),
      NOW,
    );
    expect(answered.state).toBe("replied");
    expect(itemFromEntry(answered, NOW).kindWord).toBe("New reply");
  });

  it("folds refusal system entries onto the operator reply for chat card rendering, excludes them from answeredRunIds, and keeps canReply true", () => {
    const request = req("ref-open", {
      replyTurnAt: "2026-12-29T10:01:00.000Z",
      replyTurnRunId: "run-1",
      conversationState: "refused",
    });
    const refusalThread: OperatorInboxThreadResult = {
      id: "ref-open",
      revision: 1,
      unread: false,
      body: null,
      conversationState: "refused",
      replyTarget: { agentId: "alpha", agentName: "Alpha", live: true },
      messages: [
        {
          id: "msg-op-1",
          role: "operator",
          at: "2026-12-29T10:01:00.000Z",
          runId: "run-1",
          parts: [{ type: "text", text: "Can you check?" }],
        },
        {
          id: "run-1:system-error",
          role: "agent",
          at: "2026-12-29T10:01:02.000Z",
          runId: "run-1",
          parts: [{ type: "text", text: "⚠️ Provider credits are exhausted. Add credits for your provider." }],
          system: {
            type: "billing",
            severity: "error",
            data: {
              runId: "run-1",
              modelFailure: {
                reason: "billing",
                title: "Provider credits are exhausted",
                message: "Add credits for your provider.",
                attempts: [],
                errors: [],
                why: "",
              },
            },
          },
        },
      ],
    };

    expect(answeredRunIds(refusalThread)).toEqual([]);
    expect(entryOfferOf(refusalThread, request).canReply).toBe(true);

    const rows = entryThreadRows(refusalThread);
    expect(rows).toHaveLength(2);
    expect(rows[1].system?.type).toBe("billing");

    const converted = convertToThreadMessages(rows);
    expect(converted).toHaveLength(1);
    const timelineAfter = (converted[0].metadata?.custom as { timelineAfter?: Array<{ custom?: { system?: { type?: string } } }> } | undefined)?.timelineAfter;
    expect(timelineAfter).toHaveLength(1);
    expect(timelineAfter?.[0].custom?.system?.type).toBe("billing");
  });
});
