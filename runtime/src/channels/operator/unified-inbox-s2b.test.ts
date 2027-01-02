import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import { onArcChanged } from "../../arc-live/events.js";
import { createContact, MAIN_LIST_ID } from "../../flowdown/runtime/contacts.js";
import { INBOX_THREAD_POINTER_SKEW_MS } from "../../gateway/inbox-thread-turn-read.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  extractLiftedChoicesFromCard,
  OPERATOR_REQUEST_CARDS_BY_UI_ID_SQL,
  unsupportedInboxBodyCardReason,
  type InboxBodyCardSnapshot,
} from "./card-lifting.js";
import {
  MAX_TRACKED_OPEN_REPLY_TURNS,
  OPEN_REPLY_TURNS_SQL,
  computeOperatorConversationState,
  loadOpenOperatorReplyTurns,
  noteOperatorReplyTurnStarted,
  observeOperatorReplyAssistantOutput,
  observeOperatorReplyRunProgress,
  operatorConversationObserverStats,
  resetOperatorConversationStateForTests,
} from "./conversation-state.js";
import {
  INBOX_NO_REPLY_YET_MS,
  MAX_INBOX_THREAD_POINTERS,
  normalizeInboxBodyForWire,
  validateInboxBody,
} from "./entry-fields.js";
import type { InboxThreadMessage, InboxThreadPointer } from "./inbox-conversation-contract.js";
import { extractPointedTurnMessages, type RawTranscriptMessage } from "./inbox-thread.js";
import { updateOwnQuestion } from "./own-questions.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  dismissOperatorRequest,
  getOperatorInboxThread,
  getOperatorRequest,
  listOperatorRequests,
  markOperatorNoticesRead,
  noteOperatorBodyCardUpdated,
  notifyOperator,
  replyToOperatorRequest,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
  undoDismissOperatorRequest,
} from "./registry.js";
import {
  installOperatorChatBridge,
  isSameAgentSessionKey,
  operatorRequestAgentId,
  operatorRequestSameAgentReplyTarget,
  type OperatorChatBridge,
  type OperatorReplySessionResolution,
  type OperatorReplyTurnDeliveryParams,
  type OperatorReplyTurnDeliveryResult,
} from "./request-entries.js";

const ALPHA_MAIN = "agent:alpha:aa:root";
const ALPHA_CHILD = "agent:alpha:subagent:child";
const ALPHA_ALT = "agent:alpha:subagent:alt-live";
const ALPHA_FRESH = "agent:alpha:aa:fresh-1";
const BETA_CHILD = "agent:beta:subagent:same-tree-other-agent";
const ALPHA_STRANGER = "agent:alpha:aa:other-tree";

const CARD_APPROVAL_ID = "ui_aaaaaaaaaaaaaaaaaaaa";
const CARD_INFO_ID = "ui_bbbbbbbbbbbbbbbbbbbb";
const CARD_OTHER_CHAT_ID = "ui_cccccccccccccccccccc";
const CARD_CLOSED_ID = "ui_dddddddddddddddddddd";

type DeliveredTurn = Parameters<OperatorChatBridge["deliverTurn"]>[0];

let tempDir: string;
let deliveredTurns: DeliveredTurn[];
let deliveredReplies: Array<OperatorReplyTurnDeliveryParams & { observedReplyToInDb?: string }>;
let recordedCardResponses: Array<{
  uiId: string;
  action: string;
  requestId: string;
  expectRevision?: number;
}>;
let resolveSessionCalls: Array<{
  agentId: string;
  preferredSessionKey?: string;
  askingSessionKey?: string;
  projectId?: string;
  preferFresh?: boolean;
}>;
let cardsById: Map<string, InboxBodyCardSnapshot>;
let liveSessions: Set<string>;
let nextSessionResolution:
  | ((params: {
      agentId: string;
      preferredSessionKey?: string;
      askingSessionKey?: string;
      projectId?: string;
      preferFresh?: boolean;
    }) => OperatorReplySessionResolution)
  | null;
let transcriptsByPointer: Map<string, InboxThreadMessage[]>;
let replyCounter: number;
/** When set, what the bridge answers a reply delivery with (as the gateway bridge would), instead of a fresh run. */
let replyOverride: ((params: OperatorReplyTurnDeliveryParams) => OperatorReplyTurnDeliveryResult) | null;
let uninstallBridge: (() => void) | undefined;

function makeConfirmCard(overrides: Partial<InboxBodyCardSnapshot> = {}): InboxBodyCardSnapshot {
  return {
    uiId: CARD_APPROVAL_ID,
    sessionKey: ALPHA_CHILD,
    state: "open",
    round: 1,
    revision: 1,
    finalActions: ["approve", "hold"],
    spec: {
      components: [
        { id: "btn-approve", component: "Button", action: { event: { name: "approve" } }, child: "lbl-approve" },
        { id: "lbl-approve", component: "Text", text: "Approve release" },
        { id: "btn-hold", component: "Button", action: { event: { name: "hold" } }, child: "lbl-hold" },
        { id: "lbl-hold", component: "Text", text: "Hold release" },
      ],
    },
    data: {},
    ...overrides,
  };
}

function makeInfoCard(overrides: Partial<InboxBodyCardSnapshot> = {}): InboxBodyCardSnapshot {
  return {
    uiId: CARD_INFO_ID,
    sessionKey: ALPHA_CHILD,
    state: "open",
    round: 1,
    revision: 1,
    finalActions: [],
    spec: {
      components: [{ id: "t1", component: "Text", text: "All green" }],
    },
    data: {},
    ...overrides,
  };
}

async function callQuestions(
  params: Record<string, unknown>,
  opts: { sessionKey?: string; agentId?: string } = {},
): Promise<Record<string, unknown>> {
  const sessionKey = opts.sessionKey ?? ALPHA_CHILD;
  const agentId = opts.agentId ?? "alpha";
  markInboxWritingSkillConfirmedForTests(sessionKey);
  const tool = createQuestionsTool(agentId, sessionKey, { agentId, sessionKey }, async () => ({ ok: true }));
  const res = await tool.execute("call-1", params);
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));

  tempDir = mkdtempSync(join(tmpdir(), "player-one-inbox-s2b-"));
  setOrchestrationDbPathForTests(join(tempDir, "orchestration.db"));
  setPlayerOneDbPathForTests(join(tempDir, "player-one.db"));
  getOrchestrationDb();
  resetOperatorConversationStateForTests();
  resetInboxWritingGateForTests();

  deliveredTurns = [];
  deliveredReplies = [];
  recordedCardResponses = [];
  resolveSessionCalls = [];
  cardsById = new Map([
    [CARD_APPROVAL_ID, makeConfirmCard()],
    [CARD_INFO_ID, makeInfoCard()],
    [CARD_OTHER_CHAT_ID, makeConfirmCard({ uiId: CARD_OTHER_CHAT_ID, sessionKey: ALPHA_STRANGER })],
    [CARD_CLOSED_ID, makeConfirmCard({ uiId: CARD_CLOSED_ID, state: "answered" })],
  ]);
  liveSessions = new Set([ALPHA_MAIN, ALPHA_CHILD, ALPHA_ALT]);
  nextSessionResolution = null;
  transcriptsByPointer = new Map();
  replyCounter = 0;
  replyOverride = null;

  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({
      emitAlert: () => undefined,
      hasConnectedBrowser: () => false,
    }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));

  const inSameTree = (a: string, b: string) => {
    const tree = new Set([ALPHA_MAIN, ALPHA_CHILD, ALPHA_ALT, BETA_CHILD]);
    return tree.has(a) && tree.has(b);
  };

  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (turn) => {
      deliveredTurns.push(turn);
    },
    deliverReplyTurn: async (params) => {
      replyCounter += 1;
      const storedNow = getOperatorRequest(params.data.requestId);
      deliveredReplies.push({
        ...params,
        observedReplyToInDb: storedNow?.replyTo,
      });
      if (replyOverride) {
        return replyOverride(params);
      }
      const runId = `run-reply-${replyCounter}`;
      const userMessageId = `msg-op-${replyCounter}`;
      const sessionId = `sid-${params.sessionKey.replace(/[^a-z0-9]/gi, "-")}`;
      return { delivered: true, runId, userMessageId, sessionId };
    },
    resolveReplySession: async (params) => {
      resolveSessionCalls.push({ ...params });
      if (nextSessionResolution) {
        return nextSessionResolution(params);
      }
      if (!params.preferFresh && params.preferredSessionKey && liveSessions.has(params.preferredSessionKey)) {
        return {
          ok: true,
          sessionKey: params.preferredSessionKey,
          sessionId: `sid-${params.preferredSessionKey}`,
          changed: false,
          createdFresh: false,
        };
      }
      if (!params.preferFresh && liveSessions.has(ALPHA_ALT) && params.agentId === "alpha") {
        return {
          ok: true,
          sessionKey: ALPHA_ALT,
          sessionId: `sid-${ALPHA_ALT}`,
          changed: true,
          createdFresh: false,
        };
      }
      const freshKey = `agent:${params.agentId}:aa:fresh-${resolveSessionCalls.length}`;
      liveSessions.add(freshKey);
      return {
        ok: true,
        sessionKey: freshKey,
        sessionId: `sid-${freshKey}`,
        changed: true,
        createdFresh: true,
      };
    },
    inspectReplyTarget: ({ agentId, sessionKey }) => ({
      agentId,
      agentName: agentId === "alpha" ? "Alpha Lead" : agentId,
      live: Boolean(sessionKey && liveSessions.has(sessionKey)),
    }),
    readThreadTurn: async (pointer: InboxThreadPointer) => {
      const turn = transcriptsByPointer.get(`${pointer.sessionKey}:${pointer.sessionId}:${pointer.runId}`) ?? [];
      // As the real reader (gateway/inbox-thread-turn-read.ts): it looks for the operator's row only from the
      // pointer's time, less the skew, onwards. A pointer stamped later than its row reads as an empty turn.
      const operatorRow = turn.find((message) => message.role === "operator");
      if (operatorRow && Date.parse(operatorRow.at) < Date.parse(pointer.at) - INBOX_THREAD_POINTER_SKEW_MS) {
        return [];
      }
      return turn;
    },
    getBodyCard: (uiId) => cardsById.get(uiId) ?? null,
    recordCardResponse: (params) => {
      recordedCardResponses.push(params);
      const existing = cardsById.get(params.uiId);
      if (existing) {
        cardsById.set(params.uiId, { ...existing, state: "answered", revision: existing.revision + 1 });
      }
      return true;
    },
    canReplyToSession: (asking, target) => isSameAgentSessionKey(asking, target) && inSameTree(asking, target),
    chatTitle: () => "Alpha Chat",
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  resetOperatorConversationStateForTests();
  resetInboxWritingGateForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("unified inbox step 2b: body as chat message & body-card choice lifting", () => {
  it("validates chat-message body, lifts body card finalActions into options with optionFromCard, answers + records card response, and marks updated on ui_update without bumping updatedAt", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Ship release 5.0?",
      body: {
        markdown: "Review the release card below.",
        uiIds: [CARD_APPROVAL_ID, CARD_INFO_ID],
      },
      options: ["Ask legal first", "Defer"],
    });
    expect(asked.ok).toBe(true);
    const requestId = String(asked.requestId);

    const row = getOperatorRequest(requestId)!;
    expect(row.body).toEqual({
      markdown: "Review the release card below.",
      uiIds: [CARD_APPROVAL_ID, CARD_INFO_ID],
    });
    // Explicitly authored options kept + lifted card finalActions merged without duplicates
    expect(row.options).toEqual(["Ask legal first", "Defer", "Approve release", "Hold release"]);
    expect(row.optionFromCard).toEqual({
      "Approve release": { uiId: CARD_APPROVAL_ID, action: "approve", cardRevision: 1 },
      "Hold release": { uiId: CARD_APPROVAL_ID, action: "hold", cardRevision: 1 },
    });

    // Rejects unknown card and cross-session card on write
    expect(
      await callQuestions({
        action: "ask",
        question: "Bad card?",
        body: { uiIds: ["ui_eeeeeeeeeeeeeeeeeeee"] },
      }),
    ).toMatchObject({ ok: false, error: "unknown_body_card" });
    expect(
      await callQuestions({
        action: "ask",
        question: "Other chat card?",
        body: { uiIds: [CARD_OTHER_CHAT_ID] },
      }),
    ).toMatchObject({ ok: false, error: "body_card_wrong_session" });

    // Create a newer entry so we can prove ui_update does NOT bump updatedAt / sort order
    vi.advanceTimersByTime(10_000);
    const newer = await callQuestions({ action: "ask", question: "Newer ask?" });
    const newerId = String(newer.requestId);
    const initialUpdatedAt = getOperatorRequest(requestId)!.updatedAt;
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([newerId, requestId]);

    // Simulate ui_update on the body card: sets updatedMark = 1, keeps updatedAt & sort order unchanged
    vi.advanceTimersByTime(10_000);
    cardsById.set(CARD_APPROVAL_ID, makeConfirmCard({ revision: 2 }));
    const markedIds = noteOperatorBodyCardUpdated(CARD_APPROVAL_ID);
    expect(markedIds).toEqual([requestId]);
    const afterCardUpdate = getOperatorRequest(requestId)!;
    expect(afterCardUpdate.updated).toBe(true);
    expect(afterCardUpdate.updatedAt).toBe(initialUpdatedAt);
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([newerId, requestId]);

    // P2-4: pressing a lifted choice AFTER ui_update changed the card (revision 1 -> 2)
    // is refused as stale_card until the entry re-lifts at the card's new revision
    const staleCardPress = await respondToOperatorRequest({
      requestId,
      answer: "Approve release",
      revision: 1,
      via: "in-app",
    });
    expect(staleCardPress).toMatchObject({ ok: false, error: "stale_card" });
    expect(recordedCardResponses).toHaveLength(0);

    // Updating the entry with its body re-lifts at card revision 2 and snapshots cardRevisions
    const updated = updateOwnQuestion({
      requestId,
      sessionKey: ALPHA_CHILD,
      tagline: "Refreshed tagline",
      body: {
        markdown: "Review the release card below.",
        uiIds: [CARD_APPROVAL_ID, CARD_INFO_ID],
      },
      options: ["Ask legal first", "Defer"],
    });
    expect(updated).toEqual({ ok: true, revision: 2 });
    expect(getOperatorRequest(requestId)!.revisions?.[0]?.cardRevisions).toEqual({
      [CARD_APPROVAL_ID]: 2,
      [CARD_INFO_ID]: 1,
    });

    // If the card drops the action from finalActions even at revision 2, press is also refused stale_card
    cardsById.set(CARD_APPROVAL_ID, makeConfirmCard({ revision: 2, finalActions: ["hold"] }));
    const droppedActionPress = await respondToOperatorRequest({
      requestId,
      answer: "Approve release",
      revision: 2,
      via: "in-app",
    });
    expect(droppedActionPress).toMatchObject({ ok: false, error: "stale_card" });
    expect(recordedCardResponses).toHaveLength(0);
    // Restore finalActions at revision 2
    cardsById.set(CARD_APPROVAL_ID, makeConfirmCard({ revision: 2 }));

    // Stale-press guard still rejects old entry revision on lifted choice
    const stale = await respondToOperatorRequest({
      requestId,
      answer: "Approve release",
      revision: 1,
      via: "in-app",
    });
    expect(stale).toMatchObject({ ok: false, error: "stale_revision" });
    expect(recordedCardResponses).toHaveLength(0);

    // Pressing the lifted choice with current entry + card revision answers entry AND records card response with expectRevision
    const answered = await respondToOperatorRequest({
      requestId,
      answer: "Approve release",
      revision: 2,
      via: "in-app",
      from: { displayName: "Operator" },
    });
    expect(answered.ok).toBe(true);
    expect(recordedCardResponses).toEqual([
      {
        uiId: CARD_APPROVAL_ID,
        action: "approve",
        requestId,
        expectRevision: 2,
      },
    ]);
    // Outcome turn mentions the lifted card action
    expect(deliveredTurns.at(-1)?.input.text).toContain(CARD_APPROVAL_ID);
    expect(deliveredTurns.at(-1)?.input.text).toContain("approve");
    // Button press NEVER created a session
    expect(resolveSessionCalls).toHaveLength(0);

    // An already-answered card in body.uiIds displays without lifting its finalActions into options
    const withClosedCard = await callQuestions({
      action: "ask",
      question: "Review settled receipt card?",
      body: { uiIds: [CARD_CLOSED_ID] },
    });
    expect(withClosedCard.ok).toBe(true);
    const closedCardRow = getOperatorRequest(String(withClosedCard.requestId))!;
    expect(closedCardRow.optionFromCard).toBeUndefined();
    expect(closedCardRow.options).toBeUndefined();
  });

  it("refuses open body cards with forms, secret fields, required inputs, or non-button final actions across ask/inform/update/replace and refuses lifted presses on them", async () => {
    const SECRET_FORM_CARD_ID = "ui_22222222222222222222";
    const PLAIN_FORM_CARD_ID = "ui_33333333333333333333";
    const REQUIRED_FIELD_CARD_ID = "ui_44444444444444444444";
    const CHOICE_CARDS_ACTION_ID = "ui_55555555555555555555";
    const ANSWERED_FORM_CARD_ID = "ui_66666666666666666666";

    cardsById.set(SECRET_FORM_CARD_ID, {
      uiId: SECRET_FORM_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["submit"],
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["secret"] },
          {
            id: "secret",
            component: "VaultField",
            label: "API key",
            required: true,
            value: { path: "/__vault/api_key" },
          },
        ],
      },
      data: {},
    });

    cardsById.set(PLAIN_FORM_CARD_ID, {
      uiId: PLAIN_FORM_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["submit"],
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["note"] },
          { id: "note", component: "TextField", label: "Note", value: { path: "/answers/note" } },
        ],
      },
      data: { answers: { note: "" } },
    });

    cardsById.set(REQUIRED_FIELD_CARD_ID, {
      uiId: REQUIRED_FIELD_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["send"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["reason", "send"] },
          { id: "reason", component: "TextField", label: "Reason", required: true, value: { path: "/reason" } },
          { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
        ],
      },
      data: { reason: "" },
    });

    cardsById.set(CHOICE_CARDS_ACTION_ID, {
      uiId: CHOICE_CARDS_ACTION_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["choose"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["pick"] },
          {
            id: "pick",
            component: "ChoiceCards",
            options: [
              { value: "a", title: "Option A" },
              { value: "b", title: "Option B" },
            ],
            value: { path: "/pick" },
            action: { event: { name: "choose" } },
          },
        ],
      },
      data: { pick: "" },
    });

    cardsById.set(ANSWERED_FORM_CARD_ID, {
      uiId: ANSWERED_FORM_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "answered",
      round: 1,
      revision: 1,
      finalActions: ["submit"],
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["secret"] },
          {
            id: "secret",
            component: "VaultField",
            label: "API key",
            required: true,
            value: { path: "/__vault/api_key" },
          },
        ],
      },
      data: {},
    });

    // ask refuses a secret form card with a plain reason and creates no entry
    const askSecret = await callQuestions({
      action: "ask",
      question: "Enter the API key",
      body: { uiIds: [SECRET_FORM_CARD_ID] },
    });
    expect(askSecret).toMatchObject({ ok: false, error: "body_card_form_not_supported" });
    expect(String(askSecret.message)).toMatch(/secret|form/i);
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(0);

    // ask also refuses a plain FormFlow, a required-field card, and a ChoiceCards final-action card
    for (const badId of [PLAIN_FORM_CARD_ID, REQUIRED_FIELD_CARD_ID, CHOICE_CARDS_ACTION_ID]) {
      const refused = await callQuestions({
        action: "ask",
        question: "Needs input",
        body: { uiIds: [badId] },
      });
      expect(refused, badId).toMatchObject({ ok: false, error: "body_card_form_not_supported" });
    }

    // inform refuses an open form card too
    const informSecret = await callQuestions({
      action: "inform",
      question: "API key form attached",
      body: { uiIds: [SECRET_FORM_CARD_ID] },
    });
    expect(informSecret).toMatchObject({ ok: false, error: "body_card_form_not_supported" });

    // An already-answered form card displays read-only without lifting and is allowed
    const askAnsweredForm = await callQuestions({
      action: "ask",
      question: "Confirm receipt?",
      body: { uiIds: [ANSWERED_FORM_CARD_ID] },
    });
    expect(askAnsweredForm.ok).toBe(true);
    const entryId = String(askAnsweredForm.requestId);

    // update and replace refuse adding an open form card to an existing entry
    const updated = updateOwnQuestion({
      requestId: entryId,
      sessionKey: ALPHA_CHILD,
      body: { uiIds: [SECRET_FORM_CARD_ID] },
    });
    expect(updated).toMatchObject({ ok: false, error: "body_card_form_not_supported" });

    const replaced = await callQuestions({
      action: "replace",
      requestId: entryId,
      question: "Enter the API key instead",
      body: { uiIds: [SECRET_FORM_CARD_ID] },
    });
    expect(replaced).toMatchObject({ ok: false, error: "body_card_form_not_supported" });

    // Even if an older entry already holds a lifted choice pointing at a secret/form card,
    // pressing that option must be refused rather than counting an empty press as the answer.
    const legacy = await askOperator({
      question: "Legacy secret form entry",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHILD },
      body: { uiIds: [SECRET_FORM_CARD_ID] },
      options: ["submit"],
      optionFromCard: { submit: { uiId: SECRET_FORM_CARD_ID, action: "submit", cardRevision: 1 } },
    });
    const emptyPress = await respondToOperatorRequest({
      requestId: legacy.requestId,
      answer: "submit",
      revision: 1,
      via: "in-app",
    });
    expect(emptyPress).toMatchObject({ ok: false, error: "card_requires_form" });
    expect(getOperatorRequest(legacy.requestId)?.status).toBe("pending");
    expect(recordedCardResponses).toHaveLength(0);

    // Cards with optional inputs (yes-or-no preview TextField) or interactive ChoiceCards + Button
    // (shipped checklist recipe) must also be refused and never lifted as plain options.
    const CHECKLIST_CARD_ID = "ui_77777777777777777777";
    const OPTIONAL_INPUT_CARD_ID = "ui_ffffffffffffffffffff";
    const READONLY_CHOICES_CARD_ID = "ui_gggggggggggggggggggg";

    const checklistCard: InboxBodyCardSnapshot = {
      uiId: CHECKLIST_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["submit"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["steps", "submit"] },
          {
            id: "steps",
            component: "ChoiceCards",
            options: [
              { value: "1", title: "Read the old site" },
              { value: "2", title: "Copy photos" },
            ],
            value: { path: "/done" },
            variant: "multipleSelection",
          },
          { id: "submit", component: "Button", label: "Done", action: { event: { name: "submit" } } },
        ],
      },
      data: { done: [] },
    };
    const optionalInputCard: InboxBodyCardSnapshot = {
      uiId: OPTIONAL_INPUT_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["confirm", "cancel"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["message", "actions"] },
          { id: "message", component: "TextField", label: "Preview line", value: { path: "/message" } },
          { id: "actions", component: "Row", children: ["cancel", "confirm"] },
          { id: "cancel", component: "Button", label: "Not yet", action: { event: { name: "cancel" } } },
          { id: "confirm", component: "Button", label: "Send now", action: { event: { name: "confirm" } } },
        ],
      },
      data: { message: "Draft text" },
    };
    const readonlyChoicesCard: InboxBodyCardSnapshot = {
      uiId: READONLY_CHOICES_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: ["approve"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["summary", "approve"] },
          {
            id: "summary",
            component: "ChoiceCards",
            readOnly: true,
            options: [{ value: "a", title: "Option A" }],
          },
          { id: "approve", component: "Button", label: "Approve", action: { event: { name: "approve" } } },
        ],
      },
      data: {},
    };
    cardsById.set(CHECKLIST_CARD_ID, checklistCard);
    cardsById.set(OPTIONAL_INPUT_CARD_ID, optionalInputCard);
    cardsById.set(READONLY_CHOICES_CARD_ID, readonlyChoicesCard);

    expect(extractLiftedChoicesFromCard(checklistCard)).toEqual([]);
    expect(extractLiftedChoicesFromCard(optionalInputCard)).toEqual([]);

    for (const badId of [CHECKLIST_CARD_ID, OPTIONAL_INPUT_CARD_ID]) {
      expect(
        await callQuestions({ action: "ask", question: "Interactive card", body: { uiIds: [badId] } }),
        badId,
      ).toMatchObject({ ok: false, error: "body_card_form_not_supported" });
    }

    const legacyChecklist = await askOperator({
      question: "Legacy checklist entry",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHILD },
      body: { uiIds: [CHECKLIST_CARD_ID] },
      options: ["Done"],
      optionFromCard: { Done: { uiId: CHECKLIST_CARD_ID, action: "submit", cardRevision: 1 } },
    });
    expect(
      await respondToOperatorRequest({
        requestId: legacyChecklist.requestId,
        answer: "Done",
        revision: 1,
        via: "in-app",
      }),
    ).toMatchObject({ ok: false, error: "card_requires_form" });
    expect(getOperatorRequest(legacyChecklist.requestId)?.status).toBe("pending");
    expect(recordedCardResponses).toHaveLength(0);

    // Read-only ChoiceCards + plain Button still works and lifts its Button option
    const askReadonly = await callQuestions({
      action: "ask",
      question: "Approve readonly summary?",
      body: { uiIds: [READONLY_CHOICES_CARD_ID] },
    });
    expect(askReadonly.ok).toBe(true);
    expect(getOperatorRequest(String(askReadonly.requestId))?.options).toEqual(["Approve"]);

    // Display-only cards (finalActions: []) using ChoiceCards without readOnly (e.g. picture-tiles,
    // route-rows, rows-that-open, spec-table shown to look over) stay allowed and lift no choices.
    const DISPLAY_CHOICE_CARDS_ID = "ui_hhhhhhhhhhhhhhhhhhhh";
    const DISPLAY_VAULT_CARD_ID = "ui_iiiiiiiiiiiiiiiiiiii";
    const DISPLAY_FORMFLOW_CARD_ID = "ui_jjjjjjjjjjjjjjjjjjjj";

    const displayChoiceCards: InboxBodyCardSnapshot = {
      uiId: DISPLAY_CHOICE_CARDS_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: [],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["stays"] },
          {
            id: "stays",
            component: "ChoiceCards",
            options: { path: "/stays" },
            value: { path: "/selection" },
            variant: "mutuallyExclusive",
            action: { event: { name: "choose" } },
          },
        ],
      },
      data: {
        stays: [
          { value: "hotel-a", title: "Hotel A" },
          { value: "hotel-b", title: "Hotel B" },
        ],
      },
    };
    const displayVaultCard: InboxBodyCardSnapshot = {
      uiId: DISPLAY_VAULT_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: [],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["secret"] },
          { id: "secret", component: "VaultField", label: "API key", value: { path: "/__vault/api_key" } },
        ],
      },
      data: {},
    };
    const displayFormFlowCard: InboxBodyCardSnapshot = {
      uiId: DISPLAY_FORMFLOW_CARD_ID,
      sessionKey: ALPHA_CHILD,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: [],
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["note"] },
          { id: "note", component: "TextField", label: "Note", value: { path: "/answers/note" } },
        ],
      },
      data: { answers: { note: "" } },
    };
    cardsById.set(DISPLAY_CHOICE_CARDS_ID, displayChoiceCards);
    cardsById.set(DISPLAY_VAULT_CARD_ID, displayVaultCard);
    cardsById.set(DISPLAY_FORMFLOW_CARD_ID, displayFormFlowCard);

    expect(unsupportedInboxBodyCardReason(displayChoiceCards)).toBeNull();
    expect(extractLiftedChoicesFromCard(displayChoiceCards)).toEqual([]);

    const askDisplayCard = await callQuestions({
      action: "ask",
      question: "Look over these options?",
      options: ["Book later", "Skip"],
      body: { uiIds: [DISPLAY_CHOICE_CARDS_ID] },
    });
    expect(askDisplayCard.ok).toBe(true);
    expect(getOperatorRequest(String(askDisplayCard.requestId))?.optionFromCard).toBeUndefined();

    const informDisplayCard = await callQuestions({
      action: "inform",
      question: "Shortlist ready to browse",
      body: { uiIds: [DISPLAY_CHOICE_CARDS_ID] },
    });
    expect(informDisplayCard.ok).toBe(true);

    // Open VaultField and FormFlow cards remain refused even when finalActions is empty
    for (const badDisplayId of [DISPLAY_VAULT_CARD_ID, DISPLAY_FORMFLOW_CARD_ID]) {
      expect(unsupportedInboxBodyCardReason(cardsById.get(badDisplayId)!)).toBeTruthy();
      expect(
        await callQuestions({ action: "ask", question: "Empty finalActions form", body: { uiIds: [badDisplayId] } }),
        badDisplayId,
      ).toMatchObject({ ok: false, error: "body_card_form_not_supported" });
    }
  });

  it("reads legacy step-1 {kind} body rows cleanly on hydration and inboxThread while refusing new {kind} writes", async () => {
    expect(validateInboxBody({ kind: "url", href: "https://example.com" })).toMatchObject({
      ok: false,
      error: "invalid_body",
    });
    expect(validateInboxBody({ html: "<script>bad</script>" })).toMatchObject({
      ok: false,
      error: "inline_html_not_allowed",
    });

    const created = await askOperator({
      question: "Legacy row?",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHILD },
    });
    const legacyBody = [
      { kind: "url", href: "https://example.com/old", title: "Old report" },
      { kind: "html", workspacePath: "ws-docs/old.html", title: "Mockup" },
    ];
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET body = ? WHERE id = ?")
      .run(JSON.stringify(legacyBody), created.requestId);

    const hydrated = getOperatorRequest(created.requestId)!;
    expect(hydrated.body).toEqual(legacyBody);
    const normalized = normalizeInboxBodyForWire(hydrated.body);
    expect(normalized?.markdown).toContain("https://example.com/old");
    expect(normalized?.markdown).toContain("workspace://ws-docs/old.html");

    const thread = await getOperatorInboxThread(created.requestId);
    expect(thread.ok).toBe(true);
    if (thread.ok) {
      expect(thread.thread.body?.markdown).toContain("Old report");
    }
  });
});

describe("unified inbox step 2b: same-agent replyTo, queued replies, observer state & ended-session fallback", () => {
  it("tightens replyTo to require BOTH same tree AND exact same agentId", async () => {
    // Same agent in same tree -> allowed
    const okSameAgent = await callQuestions({
      action: "ask",
      question: "Same agent parent?",
      replyTo: ALPHA_MAIN,
    });
    expect(okSameAgent.ok).toBe(true);

    // Different agent EVEN IN SAME TREE -> refused
    const diffAgent = await callQuestions({
      action: "ask",
      question: "Different agent in same tree?",
      replyTo: BETA_CHILD,
    });
    expect(diffAgent).toMatchObject({ ok: false, error: "invalid_reply_to" });

    // Same agent OUTSIDE tree -> refused
    const outsideTree = await callQuestions({
      action: "ask",
      question: "Same agent outside tree?",
      replyTo: ALPHA_STRANGER,
    });
    expect(outsideTree).toMatchObject({ ok: false, error: "invalid_reply_to" });
  });

  it("leaves the entry unanswered when a reply's file is refused, and passes the reason on", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);
    replyOverride = () => ({ delivered: false, refusal: "Not that file." });
    const refused = await replyToOperatorRequest({ requestId, message: "See this.", via: "in-app" });
    expect(refused).toMatchObject({ ok: false, error: "attachment_refused", message: "Not that file." });
    const stored = getOperatorRequest(requestId)!;
    expect(stored.status).toBe("pending");
    expect(stored.replyTurnAt).toBeUndefined();
    expect(stored.thread ?? []).toEqual([]);
  });

  it("writes nothing to the entry (including rolling back a changed replyTo) when a coding-app reply is refused before queueing", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);
    const originalReplyTo = getOperatorRequest(requestId)!.replyTo;
    nextSessionResolution = () => ({
      ok: true,
      sessionKey: ALPHA_ALT,
      sessionId: "sid-alt-live",
      changed: true,
      createdFresh: false,
    });
    replyOverride = () => ({
      delivered: false,
      refusalError: "harness_reply_refused",
      refusal:
        "Kai runs on Claude Code, which doesn't take Inbox replies sent to another chat. Your reply wasn't sent. Open the chat in Arc and write there instead.",
    });
    const refused = await replyToOperatorRequest({ requestId, message: "See this.", via: "in-app" });
    expect(refused).toMatchObject({
      ok: false,
      error: "harness_reply_refused",
      message:
        "Kai runs on Claude Code, which doesn't take Inbox replies sent to another chat. Your reply wasn't sent. Open the chat in Arc and write there instead.",
    });
    const stored = getOperatorRequest(requestId)!;
    expect(stored.status).toBe("pending");
    expect(stored.replyTo).toBe(originalReplyTo);
    expect(stored.replyTurnAt).toBeUndefined();
    expect(stored.replyTurnRunId).toBeUndefined();
    expect(stored.thread ?? []).toEqual([]);
  });

  it("reuses the same fresh chat across two refused tries if a fresh session was created before refusal", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Ship it?",
      options: ["Ship", "Hold"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);
    let freshCreates = 0;
    nextSessionResolution = ({ preferredSessionKey }) => {
      if (preferredSessionKey === ALPHA_FRESH) {
        return {
          ok: true,
          sessionKey: ALPHA_FRESH,
          sessionId: "sid-fresh-1",
          changed: false,
          createdFresh: false,
        };
      }
      freshCreates += 1;
      return {
        ok: true,
        sessionKey: ALPHA_FRESH,
        sessionId: "sid-fresh-1",
        changed: true,
        createdFresh: true,
      };
    };
    replyOverride = () => ({ delivered: false, refusal: "Not that file." });

    const first = await replyToOperatorRequest({ requestId, message: "Try 1", via: "in-app" });
    const second = await replyToOperatorRequest({ requestId, message: "Try 2", via: "in-app" });
    expect(first).toMatchObject({ ok: false, error: "attachment_refused", message: "Not that file." });
    expect(second).toMatchObject({ ok: false, error: "attachment_refused", message: "Not that file." });
    expect(freshCreates).toBe(1);
    expect(getOperatorRequest(requestId)!.replyTo).toBe(ALPHA_FRESH);
  });

  it("queues follow-up turns with steerMode defer (never steer), carries entry + attachments, records capped thread pointers, and tracks conversationState via runId without DB work on unrelated sessions", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Approve vendor contract?",
      tagline: "Annual renewal for $12k",
      options: ["Approve", "Renegotiate"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);

    // Reading thread before any reply creates NO session and has no conversationState
    const beforeThread = await getOperatorInboxThread(requestId);
    expect(beforeThread.ok).toBe(true);
    if (beforeThread.ok) {
      expect(beforeThread.thread.messages).toEqual([]);
      expect(beforeThread.thread.conversationState).toBeUndefined();
      expect(beforeThread.thread.replyTarget).toEqual({
        agentId: "alpha",
        agentName: "Alpha Lead",
        live: true,
      });
    }
    expect(resolveSessionCalls).toHaveLength(0);

    // Send operator reply with workspace attachment
    const reply = await replyToOperatorRequest({
      requestId,
      message: "Can we cap the overage clause?",
      attachments: [
        {
          workspaceId: "ws-legal",
          path: "contracts/redline.pdf",
          fileName: "redline.pdf",
          mimeType: "application/pdf",
          size: 2048,
        },
      ],
      via: "in-app",
      from: { displayName: "Operator" },
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) {
      return;
    }
    expect(reply.runId).toBe("run-reply-1");
    expect(computeOperatorConversationState(reply.request!)).toBe("answering");

    // Entry is NOT settled
    const afterReply = getOperatorRequest(requestId)!;
    expect(afterReply.status).toBe("pending");
    expect(afterReply.replyTurnRunId).toBe("run-reply-1");
    expect(afterReply.replyTurnAt).toBeTruthy();
    expect(afterReply.agentRepliedAt).toBeUndefined();
    expect(afterReply.thread).toHaveLength(1);
    expect(afterReply.thread?.[0]).toMatchObject({
      sessionKey: ALPHA_CHILD,
      runId: "run-reply-1",
      userMessageId: "msg-op-1",
    });

    // Delivered turn used follow-up-only delivery (steerMode: "defer", never steer), carried entry context + attachments
    expect(deliveredReplies).toHaveLength(1);
    expect(deliveredReplies[0].steerMode).toBe("defer");
    expect(deliveredReplies[0].sessionKey).toBe(ALPHA_CHILD);
    expect(deliveredReplies[0].operatorText).toBe("Can we cap the overage clause?");
    expect(deliveredReplies[0].attachments).toEqual([
      {
        workspaceId: "ws-legal",
        path: "contracts/redline.pdf",
        fileName: "redline.pdf",
        mimeType: "application/pdf",
        size: 2048,
      },
    ]);
    expect(deliveredReplies[0].entryContextText).toContain(requestId);
    expect(deliveredReplies[0].entryContextText).toContain("Approve vendor contract?");
    expect(deliveredReplies[0].entryContextText).toContain("Approve");
    expect(deliveredReplies[0].entryContextText).toContain("2026-12-15T11:00:00.000Z");

    // Observer map tracks 1 session / 1 entry
    expect(operatorConversationObserverStats()).toMatchObject({
      trackedSessions: 1,
      trackedEntries: 1,
    });

    // Unrelated session event: O(1) map miss, stamps 0
    observeOperatorReplyRunProgress({ type: "start", chatId: ALPHA_STRANGER, runId: "run-other" });
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_STRANGER,
        runId: "run-other",
        text: "Unrelated chat output",
      }),
    ).toBe(0);

    // Unrelated run finishing on the SAME session MUST NOT settle our queued reply turn
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        runId: "run-earlier-in-same-chat",
        text: "Earlier turn output",
      }),
    ).toBe(0);
    // P2-3: missing or blank runId MUST fail closed (never settle waiting entries)
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        text: "Event with no runId",
      }),
    ).toBe(0);
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        runId: "   ",
        text: "Event with blank runId",
      }),
    ).toBe(0);
    expect(getOperatorRequest(requestId)!.agentRepliedAt).toBeUndefined();
    expect(computeOperatorConversationState(getOperatorRequest(requestId)!)).toBe("answering");

    // After 10 minutes with no matching reply -> no_reply_yet
    expect(
      computeOperatorConversationState(getOperatorRequest(requestId)!, Date.now() + INBOX_NO_REPLY_YET_MS + 1),
    ).toBe("no_reply_yet");

    // Simulate gateway restart: boot hydration reloads the open reply turn from SQLite
    resetOperatorConversationStateForTests();
    expect(operatorConversationObserverStats().trackedEntries).toBe(0);
    expect(loadOpenOperatorReplyTurns()).toBe(1);
    expect(operatorConversationObserverStats().trackedEntries).toBe(1);

    // Matching runId finishes -> stamps agentRepliedAt, flips to "replied", drops from memory
    vi.advanceTimersByTime(5_000);
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        runId: "run-reply-1",
        text: "Yes, legal agreed to a 5% cap.",
      }),
    ).toBe(1);
    const afterAgentReply = getOperatorRequest(requestId)!;
    expect(afterAgentReply.agentRepliedAt).toBeTruthy();
    expect(computeOperatorConversationState(afterAgentReply)).toBe("replied");
    expect(operatorConversationObserverStats().trackedEntries).toBe(0);

    // Thread pointers cap at MAX_INBOX_THREAD_POINTERS (50)
    for (let i = 0; i < MAX_INBOX_THREAD_POINTERS + 5; i += 1) {
      await replyToOperatorRequest({ requestId, message: `Follow-up ${i}`, via: "in-app" });
    }
    expect(getOperatorRequest(requestId)!.thread).toHaveLength(MAX_INBOX_THREAD_POINTERS);

    // Dismissing drops from observer; undoDismiss re-tracks if reply turn was still open
    await dismissOperatorRequest({ requestId, via: "in-app", undoWindowMs: 10_000 });
    expect(operatorConversationObserverStats().trackedEntries).toBe(0);
    await undoDismissOperatorRequest({ requestId });
    expect(operatorConversationObserverStats().trackedEntries).toBe(1);

    // Closing drops from observer
    await closeOperatorRequest({ requestId, outcome: "Resolved" });
    expect(operatorConversationObserverStats().trackedEntries).toBe(0);
  });

  /** Asks, opens (reads) the entry and writes in it: what is left is the agent's reply. */
  async function askReadAndReply(question: string, extra: Partial<Parameters<typeof askOperator>[0]> = {}) {
    const { requestId } = await askOperator({
      question,
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHILD },
      channels: [],
      timeoutMs: 60 * 60_000,
      ...extra,
    });
    markOperatorNoticesRead([requestId]);
    const reply = await replyToOperatorRequest({ requestId, message: "Why now?", via: "in-app" });
    expect(reply.ok).toBe(true);
    expect(getOperatorRequest(requestId)?.unread).toBeUndefined();
    vi.advanceTimersByTime(5_000);
    const agentReplies = () =>
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        runId: reply.runId,
        text: "It is ready.",
      });
    return { requestId, agentReplies };
  }

  it("makes a read entry unread again when the agent replies, announces it once, and notifies nobody", async () => {
    const { requestId, agentReplies } = await askReadAndReply("Ship it?");
    const sent = vi.fn(async () => ({ ok: true }));
    setOperatorOutboundSender(sent);
    const changes: unknown[] = [];
    const off = onArcChanged((change) => changes.push(change));
    try {
      expect(agentReplies()).toBe(1);
    } finally {
      off();
    }
    const entry = getOperatorRequest(requestId)!;
    expect(entry.unread).toBe(true);
    expect(entry.agentRepliedAt).toBeTruthy();
    // The list and the badge read again on this one event.
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ what: "session", sessionKey: ALPHA_CHILD, reason: "question" });
    expect(sent).not.toHaveBeenCalled();

    // Read again, it stays read: the reply counts once.
    markOperatorNoticesRead([requestId]);
    expect(agentReplies()).toBe(0);
    expect(getOperatorRequest(requestId)?.unread).toBeUndefined();
  });

  it("still loses the unread mark a reply set when the entry is answered, cancelled, dismissed or timed out", async () => {
    const settle: Array<[string, (requestId: string) => Promise<unknown>]> = [
      ["answered", (requestId) => respondToOperatorRequest({ requestId, answer: "Yes", via: "in-app" })],
      ["cancelled", (requestId) => cancelOperatorRequest({ requestId, reason: "No longer needed" })],
      ["dismissed", (requestId) => dismissOperatorRequest({ requestId, via: "in-app", undoWindowMs: 0 })],
      [
        "timed_out",
        async () => {
          vi.advanceTimersByTime(2 * 60 * 60_000);
          await timeoutPastDeadline();
        },
      ],
    ];
    for (const [status, act] of settle) {
      const { requestId, agentReplies } = await askReadAndReply(`Entry that ends ${status}?`);
      expect(agentReplies()).toBe(1);
      expect(getOperatorRequest(requestId)?.unread).toBe(true);
      await act(requestId);
      expect(getOperatorRequest(requestId)).toMatchObject({ status });
      expect(getOperatorRequest(requestId)?.unread, status).toBeUndefined();
    }
  });

  it("stamps a late reply without making a settled, held, dismissed or expired entry unread", async () => {
    // Written straight to the row, so the observer still tracks the reply, as when the two cross.
    const states: Array<[string, string]> = [
      ["answered", "status = 'answered'"],
      ["closed", "status = 'closed'"],
      ["being dismissed", "pendingDismissAt = '2026-12-15T23:00:00.000Z'"],
      ["held", "heldUntil = '2026-12-15T23:00:00.000Z'"],
      ["past its deadline", "deadline = '2026-12-15T09:00:00.000Z'"],
    ];
    for (const [name, change] of states) {
      const { requestId, agentReplies } = await askReadAndReply(`Entry that is ${name}?`);
      getOrchestrationDb().prepare(`UPDATE operator_requests SET ${change} WHERE id = ?`).run(requestId);
      expect(agentReplies(), name).toBe(1);
      const entry = getOperatorRequest(requestId)!;
      expect(entry.agentRepliedAt, name).toBeTruthy();
      expect(entry.unread, name).toBeUndefined();
    }
  });

  it("makes only the primary operator's entries unread, never another contact's", async () => {
    const operator = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Owner Alex",
      kind: "operator",
      isPrimary: true,
    });
    const other = createContact({ listId: MAIN_LIST_ID, kind: "customer", displayName: "Kim Example" });
    const mine = await askReadAndReply("For the operator?");
    expect(getOperatorRequest(mine.requestId)?.recipientContactId).toBe(operator.id);
    expect(mine.agentReplies()).toBe(1);
    expect(getOperatorRequest(mine.requestId)?.unread).toBe(true);

    const theirs = await askReadAndReply("For Kim?", { recipientContactId: other.id });
    expect(theirs.agentReplies()).toBe(1);
    expect(getOperatorRequest(theirs.requestId)?.agentRepliedAt).toBeTruthy();
    expect(getOperatorRequest(theirs.requestId)?.unread).toBeUndefined();
  });

  it("records no run id for a reply the bridge found no run for (a repeat of one whose turn already ran), and still delivers it", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Add these lines to the Antigravity skill?",
      options: ["Add them", "Change something"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);
    const key = `inbox-reply:${requestId}:21b4f988-fc84-4cb1-a797-63ca24463e16`;

    // The first send: the gateway bridge found the queued dispatch row and returned its run id.
    replyOverride = (params) => ({
      delivered: true,
      runId: "cebce0b3-6479-4753-b4d1-fadf453abd6c",
      userMessageId: params.idempotencyKey,
      sessionId: "sid-alpha-child",
    });
    const first = await replyToOperatorRequest({ requestId, message: "hello?", via: "in-app", idempotencyKey: key });
    expect(first.ok).toBe(true);
    expect(first.runId).toBe("cebce0b3-6479-4753-b4d1-fadf453abd6c");

    // The same reply sent again after its turn ran: the queue answers with the old receipt and has no row, so the
    // bridge (inbox-reply-bridge.ts deliverReplyTurn) returns no run id.
    replyOverride = (params) => ({
      delivered: true,
      userMessageId: params.idempotencyKey,
      sessionId: "sid-alpha-child",
    });
    const again = await replyToOperatorRequest({ requestId, message: "hello?", via: "in-app", idempotencyKey: key });
    expect(again.ok).toBe(true);
    expect(again.runId).toBeUndefined();
    expect(again.userMessageId).toBe(key);

    const stored = getOperatorRequest(requestId)!;
    // No made-up run id is stored: nothing a run sends would ever match the reply's own message id.
    expect(stored.replyTurnRunId).toBeUndefined();
    expect(stored.thread).toHaveLength(1);
    // The thread pointer keeps the earlier delivery's run id for the same message.
    expect(stored.thread?.[0]).toMatchObject({ userMessageId: key, runId: "cebce0b3-6479-4753-b4d1-fadf453abd6c" });
    expect(
      observeOperatorReplyAssistantOutput({
        sessionKey: ALPHA_CHILD,
        runId: key,
        text: "An answer under the message id",
      }),
    ).toBe(0);

    // A first reply with no run id at all still delivers; its pointer names its rows by the message id.
    const asked2 = await callQuestions({
      action: "ask",
      question: "Hold the release?",
      options: ["Hold", "Ship"],
      expiresInMinutes: 60,
    });
    const requestId2 = String(asked2.requestId);
    const key2 = `inbox-reply:${requestId2}:0e6eedcb-7c83-473a-b0fc-9639677b5645`;
    const lone = await replyToOperatorRequest({
      requestId: requestId2,
      message: "why?",
      via: "in-app",
      idempotencyKey: key2,
    });
    expect(lone.ok).toBe(true);
    expect(lone.runId).toBeUndefined();
    const stored2 = getOperatorRequest(requestId2)!;
    expect(stored2.replyTurnRunId).toBeUndefined();
    expect(stored2.thread?.[0]).toMatchObject({ userMessageId: key2, runId: key2 });
  });

  it("leaves the entry's thread exactly as it was after a same-key resend, on screen and in the next reply's context, while a new reply still appends", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "[R163-A] Pick one",
      options: ["Fine", "Later"],
      expiresInMinutes: 60,
    });
    const requestId = String(asked.requestId);
    const sessionId = "sid-alpha-child";
    // As the gateway bridge answers: the reply's own key is its message id, and the run id comes from its dispatch.
    const deliverAs = (runId?: string) => {
      replyOverride = (params) => ({
        delivered: true,
        ...(runId ? { runId } : {}),
        userMessageId: params.idempotencyKey,
        sessionId,
      });
    };
    // Each answered turn as the session transcript holds it: the operator's row at the send, then the answer.
    const answered = (runId: string, key: string, question: string, answer: string) => {
      const at = new Date().toISOString();
      transcriptsByPointer.set(`${ALPHA_CHILD}:${sessionId}:${runId}`, [
        { id: key, role: "operator", at, runId, parts: [{ type: "text", text: question }] },
        { id: `${runId}:agent`, role: "agent", at, runId, parts: [{ type: "text", text: answer }] },
      ]);
    };

    const keyOne = `inbox-reply:${requestId}:one`;
    deliverAs("2227a05b-run-one");
    answered("2227a05b-run-one", keyOne, "R163 one: which would you pick?", "I'd pick Fine.");
    expect(
      (
        await replyToOperatorRequest({
          requestId,
          message: "R163 one: which would you pick?",
          via: "in-app",
          idempotencyKey: keyOne,
        })
      ).ok,
    ).toBe(true);

    vi.advanceTimersByTime(89_000);
    const keyThree = `inbox-reply:${requestId}:da82c1f3`;
    deliverAs("91b97bcd-run-three");
    answered("91b97bcd-run-three", keyThree, "R163 three: is it urgent?", "No, it isn't urgent.");
    expect(
      (
        await replyToOperatorRequest({
          requestId,
          message: "R163 three: is it urgent?",
          via: "in-app",
          idempotencyKey: keyThree,
        })
      ).ok,
    ).toBe(true);

    const pointersBefore = getOperatorRequest(requestId)!.thread;
    const shownBefore = await getOperatorInboxThread(requestId);
    expect(shownBefore.ok).toBe(true);
    const messagesBefore = shownBefore.ok ? shownBefore.thread.messages : [];
    expect(messagesBefore.map((m) => m.parts.map((p) => ("text" in p ? p.text : "")).join(""))).toEqual([
      "R163 one: which would you pick?",
      "I'd pick Fine.",
      "R163 three: is it urgent?",
      "No, it isn't urgent.",
    ]);

    // Three's request sent again with the same key after its turn ran (a client retry): the queue answers with the
    // old receipt, so the bridge finds no run id.
    vi.advanceTimersByTime(41_000);
    deliverAs(undefined);
    const resent = await replyToOperatorRequest({
      requestId,
      message: "R163 three: is it urgent?",
      via: "in-app",
      idempotencyKey: keyThree,
    });
    expect(resent.ok).toBe(true);
    expect(resent.runId).toBeUndefined();

    // The thread is exactly as before: no pointer re-stamped with the resend's time, none moved.
    expect(getOperatorRequest(requestId)!.thread).toEqual(pointersBefore);
    expect(resent.request?.thread).toEqual(pointersBefore);
    // On screen: the entry's conversation still shows three's exchange.
    const shownAfter = await getOperatorInboxThread(requestId);
    expect(shownAfter.ok && shownAfter.thread.messages).toEqual(messagesBefore);

    // A genuinely new reply (a new key) still appends a pointer, and its turn's "Recent inbox thread" still has three.
    vi.advanceTimersByTime(107_000);
    const keyFive = `inbox-reply:${requestId}:five`;
    deliverAs("5e5e5e5e-run-five");
    const five = await replyToOperatorRequest({
      requestId,
      message: "R163 five: still there?",
      via: "in-app",
      idempotencyKey: keyFive,
    });
    expect(five.ok).toBe(true);
    const pointersAfter = getOperatorRequest(requestId)!.thread ?? [];
    expect(pointersAfter.slice(0, -1)).toEqual(pointersBefore);
    expect(pointersAfter.at(-1)).toMatchObject({ userMessageId: keyFive, runId: "5e5e5e5e-run-five" });
    const fiveContext = deliveredReplies.at(-1)!.entryContextText;
    expect(fiveContext).toContain("Recent inbox thread:");
    expect(fiveContext).toContain("R163 three: is it urgent?");
    expect(fiveContext).toContain("No, it isn't urgent.");
  });

  it("moves ended sessions to another live session of the exact same agent or creates a fresh one, recording replyTo BEFORE delivery", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Follow up after session ended?",
    });
    const requestId = String(asked.requestId);

    // Original session ended, but ALPHA_ALT (same agent in project/tree) is live
    liveSessions.delete(ALPHA_CHILD);
    const firstReply = await replyToOperatorRequest({
      requestId,
      message: "Still waiting on numbers?",
      via: "in-app",
    });
    expect(firstReply.ok).toBe(true);
    if (firstReply.ok) {
      expect(firstReply.sessionKey).toBe(ALPHA_ALT);
    }
    // CRITICAL INVARIANT: replyTo was persisted in SQLite BEFORE deliverReplyTurn executed
    expect(deliveredReplies.at(-1)?.observedReplyToInDb).toBe(ALPHA_ALT);
    expect(getOperatorRequest(requestId)!.replyTo).toBe(ALPHA_ALT);

    // Now ALPHA_ALT also ended -> creates fresh session of exact same agent `alpha`, recording replyTo BEFORE delivery
    liveSessions.delete(ALPHA_ALT);
    const secondReply = await replyToOperatorRequest({
      requestId,
      message: "Checking in again",
      via: "in-app",
    });
    expect(secondReply.ok).toBe(true);
    if (secondReply.ok && secondReply.sessionKey) {
      expect(secondReply.sessionKey.startsWith("agent:alpha:")).toBe(true);
      expect(secondReply.sessionKey).not.toBe(ALPHA_ALT);
      expect(deliveredReplies.at(-1)?.observedReplyToInDb).toBe(secondReply.sessionKey);
      expect(getOperatorRequest(requestId)!.replyTo).toBe(secondReply.sessionKey);
    }
  });

  it("P2-1: derives owning agent from asker (not legacy cross-agent replyTo) and falls back to asker's own agent", async () => {
    const legacy = await askOperator({
      question: "Legacy step-1 row with cross-agent replyTo?",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHILD },
      replyTo: BETA_CHILD,
    });
    const row = getOperatorRequest(legacy.requestId)!;
    // Owning agent is `alpha` (asker), NEVER `beta` (legacy cross-agent replyTo)
    expect(operatorRequestAgentId(row)).toBe("alpha");
    expect(operatorRequestSameAgentReplyTarget(row)).toBeUndefined();

    const thread = await getOperatorInboxThread(legacy.requestId);
    expect(thread.ok).toBe(true);
    if (thread.ok) {
      expect(thread.thread.replyTarget?.agentId).toBe("alpha");
      expect(thread.thread.replyTarget?.live).toBe(false);
    }

    // Replying ignores BETA_CHILD and routes to an `alpha` session (never `beta`)
    const reply = await replyToOperatorRequest({
      requestId: legacy.requestId,
      message: "Reply must stay with alpha",
      via: "in-app",
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.sessionKey).toBe(ALPHA_ALT);
      expect(deliveredReplies.at(-1)?.observedReplyToInDb).toBe(ALPHA_ALT);
      expect(getOperatorRequest(legacy.requestId)!.replyTo).toBe(ALPHA_ALT);
    }
  });

  it("supports flow entries with declared ownerAgentId (fresh session on first reply) and refuses undeclared flows, passthrough/engram, jobs, cron, webhooks, and harnesses with no_chat", async () => {
    // 1. Flow with explicitly declared ownerAgentId
    const ownedFlow = await askOperator({
      question: "Approve invoice #99?",
      options: ["Approve", "Reject"],
      source: {
        kind: "flow",
        runId: "flow-run-1",
        dispatchId: "disp-1",
        stepName: "approve",
        ownerAgentId: "alpha",
      },
    });

    // Before first typed reply: replyTarget advertises alpha (live: false), NO session created
    const beforeFlowThread = await getOperatorInboxThread(ownedFlow.requestId);
    expect(beforeFlowThread.ok).toBe(true);
    if (beforeFlowThread.ok) {
      expect(beforeFlowThread.thread.replyTarget).toEqual({
        agentId: "alpha",
        agentName: "Alpha Lead",
        live: false,
      });
    }
    expect(resolveSessionCalls).toHaveLength(0);

    // First typed reply starts a fresh session of alpha (`preferFresh: true`), records replyTo BEFORE delivery
    nextSessionResolution = ({ agentId, preferFresh }) => {
      expect(agentId).toBe("alpha");
      expect(preferFresh).toBe(true);
      liveSessions.add(ALPHA_FRESH);
      return { ok: true, sessionKey: ALPHA_FRESH, sessionId: "sid-fresh", changed: true, createdFresh: true };
    };
    const flowReply = await replyToOperatorRequest({
      requestId: ownedFlow.requestId,
      message: "Does this include VAT?",
      via: "in-app",
    });
    expect(flowReply.ok).toBe(true);
    if (flowReply.ok) {
      expect(flowReply.sessionKey).toBe(ALPHA_FRESH);
    }
    expect(deliveredReplies.at(-1)?.observedReplyToInDb).toBe(ALPHA_FRESH);
    expect(getOperatorRequest(ownedFlow.requestId)!.replyTo).toBe(ALPHA_FRESH);

    // Button press still answers the flow normally
    const flowAnswered = await respondToOperatorRequest({
      requestId: ownedFlow.requestId,
      answer: "Approve",
      via: "in-app",
    });
    expect(flowAnswered.ok).toBe(true);

    // 2. Buttons-only sources: flow without declared owner, flow with passthrough/engram, job, cron, webhook, harness, notice
    const buttonsOnlySources = [
      { kind: "flow" as const, runId: "r2", dispatchId: "d2", stepName: "s2" },
      { kind: "flow" as const, runId: "r3", dispatchId: "d3", stepName: "s3", ownerAgentId: "passthrough" },
      { kind: "flow" as const, runId: "r4", dispatchId: "d4", stepName: "s4", ownerAgentId: "engram" },
      { kind: "job" as const, jobId: "j1", runId: "jr1", taskId: "t1" },
      { kind: "cron" as const, cronId: "c1" },
      { kind: "webhook" as const, webhookId: "w1" },
      { kind: "harness" as const, contactId: "c-h1", displayName: "Codex" },
    ];
    for (const source of buttonsOnlySources) {
      const req = await askOperator({ question: `Buttons only (${source.kind})?`, source });
      const thread = await getOperatorInboxThread(req.requestId);
      expect(thread.ok).toBe(true);
      if (thread.ok) {
        expect(thread.thread.replyTarget).toBeUndefined();
        expect(thread.thread.conversationState).toBeUndefined();
      }
      const refused = await replyToOperatorRequest({ requestId: req.requestId, message: "Hello?", via: "in-app" });
      expect(refused).toMatchObject({ ok: false, error: "no_chat" });
    }

    // Arc notice without agent source is also buttons-only
    const notice = await notifyOperator({
      message: "System disk space low",
      source: { kind: "cron", cronId: "disk-check" },
    });
    expect(await replyToOperatorRequest({ requestId: notice.requestId, message: "Ack", via: "in-app" })).toMatchObject({
      ok: false,
      error: "no_chat",
    });
  });
});

describe("unified inbox step 2b: operator.inboxThread extraction & EXPLAIN QUERY PLAN", () => {
  it("extracts only pointed turns across /reset boundaries, keeping text, image, audio, file and ui_show cards while stripping other tool steps and thinking", () => {
    const transcript: RawTranscriptMessage[] = [
      {
        id: "m-unrelated-1",
        role: "user",
        timestamp: 1000,
        content: [{ type: "text", text: "Unrelated earlier chat message" }],
      },
      {
        id: "m-unrelated-2",
        role: "assistant",
        timestamp: 1500,
        content: [{ type: "text", text: "Unrelated earlier assistant reply" }],
      },
      {
        id: "m-op-1",
        clientMessageId: "m-op-1",
        role: "user",
        timestamp: 2000,
        content: [
          {
            type: "text",
            text: "Can you share the updated diagram?\n\n[Attached file: chart.png (workspaceId=ws-1, path=diagrams/chart.png, mime=image/png)]",
          },
        ],
      },
      {
        id: "m-asst-step-1",
        role: "assistant",
        timestamp: 2100,
        content: [
          { type: "thinking", thinking: "Private chain of thought that must be hidden" },
          { type: "toolCall", id: "tc-exec", name: "exec", arguments: { cmd: "ls" } },
          { type: "toolCall", id: "tc-ui", name: "ui_show", arguments: { recipe: "summary", uiId: CARD_INFO_ID } },
        ],
      },
      {
        id: "m-tool-exec",
        role: "toolResult",
        toolCallId: "tc-exec",
        toolName: "exec",
        timestamp: 2150,
        content: [{ type: "text", text: "secret stdout" }],
      },
      {
        id: "m-tool-ui",
        role: "toolResult",
        toolCallId: "tc-ui",
        toolName: "ui_show",
        timestamp: 2200,
        details: { uiId: CARD_INFO_ID },
        content: [{ type: "text", text: JSON.stringify({ uiId: CARD_INFO_ID, ok: true }) }],
      },
      {
        id: "m-asst-final",
        role: "assistant",
        timestamp: 2300,
        content: [
          { type: "text", text: "Here is the chart and voice summary." },
          { type: "image", workspaceId: "ws-1", path: "diagrams/chart.png", mimeType: "image/png" },
          {
            type: "audio",
            workspaceId: "ws-1",
            path: "notes/summary.mp3",
            mimeType: "audio/mpeg",
            durationSeconds: 14,
          },
          { type: "file", workspaceId: "ws-1", path: "docs/spec.pdf", name: "spec.pdf", mimeType: "application/pdf" },
        ],
      },
      {
        id: "m-unrelated-3",
        role: "user",
        timestamp: 3000,
        content: [{ type: "text", text: "Next unrelated user turn in the main chat" }],
      },
      {
        id: "m-unrelated-4",
        role: "assistant",
        timestamp: 3100,
        content: [{ type: "text", text: "Next unrelated assistant turn" }],
      },
    ];

    const pointer: InboxThreadPointer = {
      sessionKey: ALPHA_CHILD,
      sessionId: "sid-before-reset",
      runId: "run-1",
      userMessageId: "m-op-1",
      at: "2026-12-15T10:01:00.000Z",
    };

    const messages = extractPointedTurnMessages({ pointer, transcriptMessages: transcript });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      id: "m-op-1",
      role: "operator",
      runId: "run-1",
    });
    expect(messages[1]).toMatchObject({
      role: "agent",
      runId: "run-1",
    });

    const agentParts = messages[1].parts;
    const partTypes = agentParts.map((p) => p.type);
    // Contains ui_show toolCall + tool_result + text + image + audio + file
    expect(partTypes).toContain("toolCall");
    expect(partTypes).toContain("tool_result");
    expect(partTypes).toContain("text");
    expect(partTypes).toContain("image");
    expect(partTypes).toContain("audio");
    expect(partTypes).toContain("file");
    // Strips thinking and ordinary non-ui_show tool calls/results
    expect(partTypes).not.toContain("thinking");
    expect(JSON.stringify(agentParts)).not.toContain("Private chain of thought");
    expect(JSON.stringify(agentParts)).not.toContain("secret stdout");
    expect(JSON.stringify(agentParts)).not.toContain("tc-exec");
    expect(JSON.stringify(agentParts)).toContain(CARD_INFO_ID);
  });

  it("reads pointed turns across multiple sessions/generations in getOperatorInboxThread without including unpointed chat noise", async () => {
    const asked = await callQuestions({ action: "ask", question: "Multi-turn thread?" });
    const requestId = String(asked.requestId);

    const r1 = await replyToOperatorRequest({ requestId, message: "Turn one", via: "in-app" });
    expect(r1.ok).toBe(true);
    const r2 = await replyToOperatorRequest({ requestId, message: "Turn two", via: "in-app" });
    expect(r2.ok).toBe(true);

    const row = getOperatorRequest(requestId)!;
    const [p1, p2] = row.thread!;
    transcriptsByPointer.set(`${p1.sessionKey}:${p1.sessionId}:${p1.runId}`, [
      {
        id: p1.userMessageId,
        role: "operator",
        at: p1.at,
        runId: p1.runId,
        parts: [{ type: "text", text: "Turn one" }],
      },
      { id: "a1", role: "agent", at: p1.at, runId: p1.runId, parts: [{ type: "text", text: "Answer one" }] },
    ]);
    transcriptsByPointer.set(`${p2.sessionKey}:${p2.sessionId}:${p2.runId}`, [
      {
        id: p2.userMessageId,
        role: "operator",
        at: p2.at,
        runId: p2.runId,
        parts: [{ type: "text", text: "Turn two" }],
      },
      { id: "a2", role: "agent", at: p2.at, runId: p2.runId, parts: [{ type: "text", text: "Answer two" }] },
    ]);

    const thread = await getOperatorInboxThread(requestId);
    expect(thread.ok).toBe(true);
    if (thread.ok) {
      expect(thread.thread.id).toBe(requestId);
      expect(thread.thread.revision).toBe(1);
      expect(thread.thread.messages.map((m) => m.id)).toEqual([p1.userMessageId, "a1", p2.userMessageId, "a2"]);
    }
  });

  it("EXPLAIN QUERY PLAN proves every new step-2b DB read uses its declared index with zero table scans", () => {
    const db = getOrchestrationDb();

    // 1. Boot hydration query uses partial index idx_operator_requests_reply_waiting with LIMIT cap
    expect(OPEN_REPLY_TURNS_SQL).toContain(`LIMIT ${MAX_TRACKED_OPEN_REPLY_TURNS}`);
    const replyPlan = db.prepare(`EXPLAIN QUERY PLAN ${OPEN_REPLY_TURNS_SQL}`).all() as Array<{ detail: string }>;
    const replyText = replyPlan.map((r) => r.detail).join(" | ");
    expect(replyText).toContain("idx_operator_requests_reply_waiting");
    expect(replyText).not.toMatch(/\bSCAN\b/i);
    expect(replyText).not.toMatch(/TEMP B-TREE/i);

    // P3-2: In-memory observer map stays strictly capped at MAX_TRACKED_OPEN_REPLY_TURNS
    resetOperatorConversationStateForTests();
    for (let i = 0; i < MAX_TRACKED_OPEN_REPLY_TURNS + 10; i += 1) {
      noteOperatorReplyTurnStarted({
        requestId: `req-cap-${i}`,
        sessionKey: ALPHA_CHILD,
        runId: `run-cap-${i}`,
      });
    }
    expect(operatorConversationObserverStats().trackedEntries).toBe(MAX_TRACKED_OPEN_REPLY_TURNS);
    resetOperatorConversationStateForTests();

    // 2. Body-card reverse lookup uses operator_request_cards primary key index
    const cardPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${OPERATOR_REQUEST_CARDS_BY_UI_ID_SQL}`)
      .all(CARD_APPROVAL_ID) as Array<{ detail: string }>;
    const cardText = cardPlan.map((r) => r.detail).join(" | ");
    expect(cardText).toMatch(/SEARCH operator_request_cards USING (COVERING )?INDEX/i);
    expect(cardText).not.toMatch(/\bSCAN\b/i);
  });
});
