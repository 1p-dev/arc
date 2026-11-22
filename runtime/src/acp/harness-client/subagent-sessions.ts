/**
 * A harness's own subagents as ACP sessions of their own (Frank, 21 Nov: "they turn up as a list above the
 * chat-input and have corresponding sessions in our system"). A protocol feature, handled here once for any harness
 * whose definition takes it (`acp.subagentSessions`, declared in `client-capabilities.ts`).
 *
 * Two shapes reach the parent session: the ACP subagents RFD's `subagent_update`, which names the child's session and
 * says its state (Claude Code's adapter), and the older `subagent_spawned` and `subagent_state_update` (Codex's).
 * Either way the child's own updates come under the child's session id on the parent's connection: its brief and any
 * message to it (`session_message`), its text, thinking and steps. Each child is handed to a recorder
 * (`gateway/harness-subagent-session.ts`), which keeps it as an Arc helper session of the harness chat.
 *
 * Only the parent runs a child: the adapter takes `session/cancel` for one and refuses anything else, so a child
 * listens with its parent's read-only and folder rules for its approval prompts, and is never prompted.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import type { HarnessConnection, SessionListener } from "./connection.js";
import { ARC_SUBAGENT_STEP_META, harnessUpdateEvent } from "./events.js";

const log = createSubsystemLogger("harness-client");

/** Where a child stands, in Arc's words for a helper (the helper list reads them). */
export type HarnessSubagentStatus = "running" | "done" | "failed" | "killed";

export type HarnessSubagentNews =
  | { kind: "seen"; childSessionId: string; title?: string; description?: string; brief?: string }
  | { kind: "state"; childSessionId: string; status: HarnessSubagentStatus; error?: string };

/** What a child's record takes, from its announcement to its end, and again if its parent sends it more work. */
export type HarnessSubagentSink = {
  /** A message to the child: its brief, or a later one its parent sent it. */
  message(text: string): void;
  event(event: AcpRuntimeEvent): void;
  status(status: HarnessSubagentStatus, error?: string): void;
};

export type HarnessSubagentRecorder = (params: {
  parentSessionKey: string;
  harness: string;
  childSessionId: string;
  title?: string;
  description?: string;
}) => HarnessSubagentSink | undefined;

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 500): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** An RFD state (`{ state, stopReason?, error? }`) or an older one (`"completed"`) in Arc's words. */
function statusOf(raw: unknown): { status: HarnessSubagentStatus; error?: string } | undefined {
  if (typeof raw === "string") {
    switch (raw) {
      case "running":
        return { status: "running" };
      case "completed":
        return { status: "done" };
      case "cancelled":
        return { status: "killed" };
      case "failed":
        return { status: "failed" };
      default:
        return undefined;
    }
  }
  if (!isFields(raw)) {
    return undefined;
  }
  const error = isFields(raw.error) ? text(raw.error.message, 1_000) : undefined;
  switch (raw.state) {
    case "running":
    case "requires_action":
      return { status: "running" };
    case "idle":
      return raw.stopReason === "error"
        ? { status: "failed", ...(error ? { error } : {}) }
        : raw.stopReason === "cancelled"
          ? { status: "killed" }
          : { status: "done" };
    default:
      return undefined;
  }
}

/** What a parent session's update says of a subagent, or nothing when it is no subagent's news. */
export function readHarnessSubagentNews(update: unknown): HarnessSubagentNews[] {
  if (!isFields(update)) {
    return [];
  }
  if (update.sessionUpdate === "subagent_update") {
    const childSessionId = text(update.sessionId, 300);
    if (!childSessionId) {
      return [];
    }
    const title = text(update.title, 200);
    const description = text(update.description, 500);
    const state = statusOf(update.state);
    return [
      { kind: "seen", childSessionId, ...(title ? { title } : {}), ...(description ? { description } : {}) },
      ...(state ? [{ kind: "state" as const, childSessionId, ...state }] : []),
    ];
  }
  if (update.sessionUpdate === "subagent_spawned") {
    const childSessionId = text(update.subagentSessionId, 300);
    if (!childSessionId) {
      return [];
    }
    const title = text(update.name, 200);
    const description = text(update.task, 500);
    const brief = text(update.prompt, 20_000);
    return [
      {
        kind: "seen",
        childSessionId,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(brief ? { brief } : {}),
      },
      { kind: "state", childSessionId, status: "running" },
    ];
  }
  if (update.sessionUpdate === "subagent_state_update") {
    const childSessionId = text(update.subagentSessionId, 300);
    const state = statusOf(update.state);
    return childSessionId && state ? [{ kind: "state", childSessionId, ...state }] : [];
  }
  return [];
}

/** The text of a `session_message` to a child (its brief, or a message its parent sent it). */
function sessionMessageText(update: Fields): string | undefined {
  if (update.sessionUpdate !== "session_message" || !Array.isArray(update.content)) {
    return undefined;
  }
  const parts = update.content.flatMap((item) =>
    isFields(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : [],
  );
  return text(parts.join("\n"), 20_000);
}

type Child = {
  sink: HarnessSubagentSink;
  unlisten: () => void;
  status?: HarnessSubagentStatus;
  title?: string;
  /** The parent's step for the message it sent this child last, which the child's report completes. */
  openStep?: string;
};

/** The subagents of one parent session, on the connection it is open on. */
export class HarnessSubagentSessions {
  private readonly children = new Map<string, Child>();

  constructor(
    private readonly params: {
      parentSessionKey: string;
      definition: HarnessDefinition;
      record?: HarnessSubagentRecorder;
      /** The parent's listener rules (read-only, folders), which its children's approval prompts follow. */
      rules: () => Pick<SessionListener, "readOnly" | "folders">;
    },
  ) {}

  /** A parent's update: true when it was a subagent's news, which no turn reads. */
  heard(update: unknown, connection: HarnessConnection | undefined): boolean {
    const news = readHarnessSubagentNews(update);
    if (news.length === 0) {
      return false;
    }
    for (const item of news) {
      if (item.kind === "seen") {
        this.seen(item, connection);
      } else {
        this.state(item);
      }
    }
    return true;
  }

  /** The parent left its connection: its children's updates can no longer come, and their records end there. */
  closed(): void {
    for (const [childSessionId, child] of this.children) {
      child.unlisten();
      if (child.status === "running") {
        child.sink.status("failed", "The harness session ended before this subagent finished.");
      }
      this.children.delete(childSessionId);
    }
  }

  private seen(news: Extract<HarnessSubagentNews, { kind: "seen" }>, connection: HarnessConnection | undefined): void {
    if (this.children.has(news.childSessionId) || !connection || !this.params.record) {
      return;
    }
    if (connection.listensOn(news.childSessionId)) {
      // A session the connection already serves (the parent itself, or another chat on a shared adapter): taking it
      // as a child would move its updates and approval prompts here (security review of lane J, L2).
      log.warn(
        `evt=harness-subagent-refused session=${this.params.parentSessionKey} harness=${this.params.definition.id} why=listened`,
      );
      return;
    }
    const sink = this.params.record({
      parentSessionKey: this.params.parentSessionKey,
      harness: this.params.definition.id,
      childSessionId: news.childSessionId,
      ...(news.title ? { title: news.title } : {}),
      ...(news.description ? { description: news.description } : {}),
    });
    if (!sink) {
      return;
    }
    const rules = this.params.rules();
    const unlisten = connection.listen(news.childSessionId, {
      readOnly: rules.readOnly,
      ...(rules.folders ? { folders: rules.folders } : {}),
      update: (childUpdate) => this.childUpdate(news.childSessionId, childUpdate),
      lost: () => this.closed(),
    });
    this.children.set(news.childSessionId, { sink, unlisten, ...(news.title ? { title: news.title } : {}) });
    log.info(`evt=harness-subagent-seen session=${this.params.parentSessionKey} harness=${this.params.definition.id}`);
    if (news.brief) {
      sink.message(news.brief);
    }
  }

  /**
   * A parent's `session_message` to or from one of its children, as the step its turn shows: the RFD form hides the
   * parent's Agent call and sends its brief (to the child) and the child's report (back) as messages between the two
   * sessions. The brief opens a subagent step naming the child's session; the report completes it. Undefined for any
   * other update, which goes on as it came.
   */
  stepFor(update: unknown): Fields | undefined {
    if (!isFields(update) || update.sessionUpdate !== "session_message") {
      return undefined;
    }
    const message = sessionMessageText(update) ?? "";
    const recipient = text(update.recipientSessionId, 300);
    const sender = text(update.senderSessionId, 300);
    const toChild = recipient ? this.children.get(recipient) : undefined;
    if (toChild && recipient) {
      const stepId = `arc-subagent:${recipient}:${text(update.messageId, 200) ?? Date.now()}`;
      toChild.openStep = stepId;
      return {
        sessionUpdate: "tool_call",
        toolCallId: stepId,
        title: toChild.title ?? "Subagent",
        kind: "think",
        status: "in_progress",
        rawInput: { prompt: message },
        content: [{ type: "session", sessionId: recipient }],
        _meta: { [ARC_SUBAGENT_STEP_META]: true },
      };
    }
    const fromChild = sender ? this.children.get(sender) : undefined;
    if (fromChild?.openStep && sender) {
      const stepId = fromChild.openStep;
      fromChild.openStep = undefined;
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: stepId,
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: message } },
          { type: "session", sessionId: sender },
        ],
        _meta: { [ARC_SUBAGENT_STEP_META]: true },
      };
    }
    return undefined;
  }

  private state(news: Extract<HarnessSubagentNews, { kind: "state" }>): void {
    const child = this.children.get(news.childSessionId);
    if (!child || child.status === news.status) {
      return;
    }
    child.status = news.status;
    child.sink.status(news.status, news.error);
  }

  private childUpdate(childSessionId: string, update: unknown): void {
    const child = this.children.get(childSessionId);
    if (!child || !isFields(update)) {
      return;
    }
    const message = sessionMessageText(update);
    if (message) {
      child.sink.message(message);
      return;
    }
    // A child's own children are its news on its own session: grandchildren stay steps of the child.
    const event = harnessUpdateEvent(update, this.params.definition.acp);
    if (event) {
      child.sink.event(event);
    }
  }
}
