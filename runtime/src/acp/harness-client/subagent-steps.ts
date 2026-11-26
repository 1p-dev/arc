/**
 * The `prefixed-steps` form of a harness's own subagents (`acp.subagentSessions`), read from what it sends: a subagent
 * that has no ACP session of its own, only the parent's tool call that starts it and then its own steps on the
 * parent's session, each `toolCallId` prefixed with the child's id and a colon (Antigravity CLI 1.5.18:
 * `f4117c2a-…-e613febb4b8b:call_15963107648417643353`). Read here, and routed to the child they are; the children and
 * their records are `subagent-sessions.ts`'s.
 */

import type { HarnessSubagentSessionsForm } from "../../canon/harnesses/index.js";
import { ARC_SUBAGENT_STEP_META } from "./events.js";

type Fields = Record<string, unknown>;

/** What a harness definition says of its subagent call in this form. */
export type HarnessSubagentCallFacts = Extract<HarnessSubagentSessionsForm, { form: "prefixed-steps" }>["call"];

/** The parent's call that starts a subagent: its id, the name its input gives it and its brief. */
export type HarnessSubagentCall = {
  toolCallId: string;
  title?: string;
  brief?: string;
  /** Its input says it runs on its parent's model. */
  inheritsModel: boolean;
};

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** A call's input: an object, or the JSON text of one. */
function inputFields(raw: unknown): Fields | undefined {
  if (isFields(raw)) {
    return raw;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isToolCall(update: unknown): update is Fields {
  return isFields(update) && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update");
}

/** The parent's `tool_call` that starts a subagent, or undefined for any other update. */
export function readHarnessSubagentCall(
  update: unknown,
  facts: HarnessSubagentCallFacts,
): HarnessSubagentCall | undefined {
  if (!isFields(update) || update.sessionUpdate !== "tool_call" || text(update.title, 200) !== facts.title) {
    return undefined;
  }
  const toolCallId = text(update.toolCallId, 300);
  if (!toolCallId || harnessSubagentStepChild(update)) {
    return undefined;
  }
  const input = inputFields(update.rawInput);
  const title = text(input?.[facts.nameField], 200);
  const brief = text(input?.[facts.briefField], 20_000);
  const inherits = facts.inheritsModel;
  return {
    toolCallId,
    ...(title ? { title } : {}),
    ...(brief ? { brief } : {}),
    inheritsModel: Boolean(inherits && input?.[inherits.field] === inherits.value),
  };
}

/** A child's id as the prefix of its steps' ids: a UUID, as the harness names its conversations. */
const CHILD_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):./i;

/** The child whose step this is (its `toolCallId`'s prefix), or undefined for a step of the parent's own. */
export function harnessSubagentStepChild(update: unknown): string | undefined {
  if (!isToolCall(update) || typeof update.toolCallId !== "string") {
    return undefined;
  }
  return CHILD_PREFIX.exec(update.toolCallId.trim())?.[1]?.toLowerCase();
}

/** What the steps are routed to: the children of `subagent-sessions.ts`. */
export type HarnessSubagentStepChildren = {
  /** A child begun, its record made and its brief written; false when none was. */
  start(news: { childSessionId: string; title?: string; brief?: string; inheritsParentModel?: boolean }): boolean;
  /** One of a child's own steps. */
  step(childSessionId: string, update: Fields): void;
};

/** The `prefixed-steps` children of one parent session: which call started each, and which prefix is whose. */
export class HarnessSubagentSteps {
  /** The parent's calls that started a child, by call id: the call's id is the child's own in Arc. */
  private readonly calls = new Map<string, { title?: string; brief?: string }>();
  /** The children whose steps have not come yet, oldest first. */
  private readonly awaitingSteps: string[] = [];
  /** The prefix of each child's steps, to the child it is. */
  private readonly prefixes = new Map<string, string>();

  constructor(
    private readonly facts: HarnessSubagentCallFacts,
    private readonly children: HarnessSubagentStepChildren,
  ) {}

  /** A parent's update: true when it was a child's step, which goes to the child; the call that starts one stays the parent's. */
  heard(update: unknown): boolean {
    const prefix = harnessSubagentStepChild(update);
    if (prefix && isFields(update)) {
      const childSessionId = this.prefixes.get(prefix) ?? this.claim(prefix);
      if (!childSessionId) {
        return false;
      }
      this.children.step(childSessionId, update);
      return true;
    }
    const call = readHarnessSubagentCall(update, this.facts);
    if (!call || this.calls.has(call.toolCallId)) {
      return false;
    }
    const named = {
      ...(call.title ? { title: call.title } : {}),
      ...(call.brief ? { brief: call.brief } : {}),
    };
    if (
      this.children.start({
        childSessionId: call.toolCallId,
        ...named,
        ...(call.inheritsModel ? { inheritsParentModel: true } : {}),
      })
    ) {
      this.calls.set(call.toolCallId, named);
      this.awaitingSteps.push(call.toolCallId);
    }
    return false;
  }

  /**
   * The parent's call that started a child, as the subagent step it is: named as its input names the child, its brief
   * as its input, and naming the child's session, as the RFD form's step does. Undefined for any other update.
   */
  stepFor(update: unknown): Fields | undefined {
    if (!isToolCall(update) || typeof update.toolCallId !== "string") {
      return undefined;
    }
    const childSessionId = update.toolCallId.trim();
    const called = this.calls.get(childSessionId);
    if (!called) {
      return undefined;
    }
    return {
      ...update,
      ...(called.title ? { title: called.title } : {}),
      ...(called.brief ? { rawInput: { prompt: called.brief } } : {}),
      content: [
        ...(Array.isArray(update.content) ? update.content : []),
        { type: "session", sessionId: childSessionId },
      ],
      _meta: { ...(isFields(update._meta) ? update._meta : {}), [ARC_SUBAGENT_STEP_META]: true },
    };
  }

  clear(): void {
    this.calls.clear();
    this.awaitingSteps.length = 0;
    this.prefixes.clear();
  }

  /**
   * The child a new prefix is: the oldest call whose steps have not come yet, since the harness names its child only
   * in its steps. A prefix with no such call (a child started before this process heard its parent) is a child of its
   * own, named by the prefix.
   */
  private claim(prefix: string): string | undefined {
    let childSessionId = this.awaitingSteps.shift();
    if (!childSessionId && this.children.start({ childSessionId: prefix })) {
      childSessionId = prefix;
    }
    if (childSessionId) {
      this.prefixes.set(prefix, childSessionId);
    }
    return childSessionId;
  }
}
