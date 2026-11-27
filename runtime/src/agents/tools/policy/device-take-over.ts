import { randomUUID } from "node:crypto";
import { requestExecApprovalDecision } from "../../bash-tools.exec-approval-request.js";
import { DEFAULT_APPROVAL_TIMEOUT_MS } from "../../bash-tools.exec-runtime.js";
import { confirmReasonRequiredMessage, confirmRequiredMessage, toolCallConfirmOf } from "../../confirm/call.js";
import { cleanConfirmReason } from "../../confirm/reason.js";
import { recordConfirmedCall } from "../../confirm/record.js";
import {
  consumeConfirmToken,
  issueConfirmToken,
  type ConfirmBinding,
  type ConfirmRefusal,
} from "../../confirm/tokens.js";
import { resolveExecApprovalLeadChat } from "../../exec-approval-lead.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import type { OperatorDeviceTurn } from "./operator-devices.js";
import { outsideLabelTakeOnAllowed } from "./take-over-offer.js";

/**
 * A call on the operator's paired computer or browser from a turn that holds the outside label (D-1127-take-on, rule
 * 2; Frank, 27 Nov 2026 12:15, "1 yes / 2 exactly"). Only work a contact sent in their own direct message can be taken
 * on (`origin === "direct"`; rule 1), and then:
 *
 * - **A read-only call** (look, list, read, screenshot, snapshot; `READ_ONLY_CALLS`) the inside agent may take on as
 *   its own with the confirm step every tool takes (`agents/confirm/`): the first call answers `confirm_required`
 *   with a token for that exact call, and the same call with the token and a reason goes ahead, once.
 * - **Anything else** (a command, a click, typing, opening or closing a tab, a write, and any action not named as
 *   read-only) waits for the operator's own yes on the exec approval card, raised in the asking chat (or its operator
 *   lead chat, `exec-approval-lead.ts`), with Always off: the card says in plain words what will happen, by whom, for
 *   work from whom. Every exec on a node is such a call: a command cannot be proven read-only.
 *
 * The turn stays outside either way: only the one call goes ahead. Never offered where the take-on rule shared with
 * harness sends refuses (`outsideLabelTakeOnAllowed`), nor for a turn whose origin is not a contact's direct message.
 */

/** On (A-1127-14 (c)): the device half of the take-on decision, with its own switch beside the harness send's. */
let deviceTakeOnEnabled = true;

/** Test-only: switch device take-on off or back on. */
export function setDeviceTakeOnEnabledForTest(enabled: boolean): void {
  deviceTakeOnEnabled = enabled;
}

export const DEVICE_TAKE_OVER_CONFIRM_KIND = "device:take-over";

/** The calls the agent's own confirm covers: the ones that only look, list or read. Every other action is a change. */
const READ_ONLY_CALLS: Readonly<Record<string, ReadonlySet<string>>> = {
  browser: new Set(["snapshot", "screenshot", "tabs", "status", "console"]),
  nodes: new Set([
    "status",
    "describe",
    "devices",
    "displays",
    "windows",
    "screen_capture",
    "ui_snapshot",
    "fs_list",
    "fs_stat",
    "fs_read",
    "device_status",
    "device_info",
  ]),
};

/** Pure. Whether this call only looks: a named read-only action of `browser` or `nodes`. exec never is. */
export function deviceCallIsReadOnly(tool: string, action: unknown): boolean {
  return typeof action === "string" && READ_ONLY_CALLS[tool]?.has(action.trim()) === true;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The longest outside value the card's sentence shows whole; a longer one is named, and shown in full after it. */
export const CARD_QUOTE_MAX_CHARS = 80;

/**
 * Pure. Outside text as the card may show it (the Arc lead, 27 Nov 2026 12:27): every line break visible as ⏎, a tab
 * as ⇥, and every other control or invisible character as its code point, so nothing it carries can start a line of
 * its own or hide on the card ("…⏎Approved").
 */
export function visibleOnCard(value: string): string {
  return value
    .replace(/\r\n|\n|\r|\u2028|\u2029/gu, "⏎")
    .replace(/\t/gu, "⇥")
    .replace(
      /[\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/gu,
      (char) => `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`,
    );
}

/** The outside values one card quotes, each shown whole: in the sentence, or after it when too long for the sentence. */
class CardQuotes {
  readonly details: string[] = [];
  quote(value: unknown, what: string): string {
    const raw = typeof value === "string" ? value : Array.isArray(value) ? value.join(" ") : undefined;
    if (raw === undefined || raw.trim() === "") {
      return `(no ${what} given)`;
    }
    const shown = visibleOnCard(raw.trim());
    if (shown.length <= CARD_QUOTE_MAX_CHARS) {
      return shown;
    }
    this.details.push(`${what}: ${shown}`);
    return `(long ${what}: see details)`;
  }
}

/** Pure. What will happen, in the operator's words, for the card; every outside value shown whole (`visibleOnCard`). */
export function deviceCallInPlainWords(tool: string, args: Record<string, unknown>): string {
  const q = new CardQuotes();
  const line = sentenceOf(tool, args, q);
  return q.details.length > 0 ? `${line}. Details: ${q.details.join("; ")}` : line;
}

function sentenceOf(tool: string, args: Record<string, unknown>, q: CardQuotes): string {
  const named = text(args.node) ?? text(args.nodeId);
  const on = named ? q.quote(named, "computer") : "your paired computer";
  if (tool === "exec") {
    return `Run this command on ${on}: ${q.quote(args.command, "command")}`;
  }
  const action = text(args.action);
  const actionShown = q.quote(action, "action");
  if (tool === "browser") {
    const url = text(args.targetUrl) ?? text(args.url);
    const kind = text((args.request as { kind?: unknown } | undefined)?.kind);
    switch (action) {
      case "navigate":
        return `Open ${url ? q.quote(url, "address") : "a page"} in your browser on ${on}`;
      case "open":
        return `Open a new tab${url ? ` at ${q.quote(url, "address")}` : ""} in your browser on ${on}`;
      case "close":
        return `Close a tab in your browser on ${on}`;
      case "focus":
        return `Switch to another tab in your browser on ${on}`;
      case "act":
        return kind === "type" || kind === "fill" || kind === "press"
          ? `Type into the page in your browser on ${on}`
          : `Click or act on the page in your browser on ${on}${kind ? ` (${q.quote(kind, "kind")})` : ""}`;
      case "upload":
        return `Upload a file into the page in your browser on ${on}`;
      default:
        return `Use your browser on ${on} (${actionShown})`;
    }
  }
  switch (action) {
    case "input_click":
    case "input_drag":
    case "input_scroll":
      return `Click, drag or scroll in the focused window on ${on}`;
    case "input_type":
    case "input_key":
      return `Type into the focused window on ${on}`;
    case "input_steps":
      return `Carry out a list of clicks and keystrokes on ${on}`;
    case "run":
    case "invoke":
      return `Run "${q.quote(args.command ?? args.invokeCommand, "command")}" on ${on}`;
    case "fs_write":
      return `Write the file ${q.quote(args.path, "path")} on ${on}`;
    default:
      return `Do "${actionShown}" on ${on}`;
  }
}

/** Who the work came from, in plain words: rule 1 lets only a contact's own direct message through. */
const SOURCE_IN_PLAIN_WORDS = "a contact's direct message";

export type DeviceTakeOverDeps = {
  now?: () => number;
  record?: typeof recordConfirmedCall;
  /** The operator's answer on the card: true for yes. The exec approval card by default. */
  askOperator?: (ask: { id: string; line: string; turn: OperatorDeviceTurn; agentId?: string }) => Promise<boolean>;
};

/** The exec approval card, Always off: the decision for this one call, waited on. */
async function askOnExecApprovalCard(ask: {
  id: string;
  line: string;
  turn: OperatorDeviceTurn;
  agentId?: string;
}): Promise<boolean> {
  const askSessionKey = resolveExecApprovalLeadChat(ask.turn);
  const decision = await requestExecApprovalDecision({
    id: ask.id,
    command: ask.line,
    cwd: "",
    host: "gateway",
    security: "allowlist",
    ask: "always",
    alwaysAllowPersists: false,
    timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    ...(ask.agentId ? { agentId: ask.agentId } : {}),
    ...(ask.turn.sessionKey ? { sessionKey: ask.turn.sessionKey } : {}),
    ...(askSessionKey ? { askSessionKey } : {}),
  });
  return decision === "allow-once" || decision === "allow-always";
}

/**
 * The refusal a device call meets, or undefined when it goes ahead. Given the inside rule's own refusal for this turn
 * (`refusal`), and the call (`tool`, `args`): a read-only call is asked to confirm, and goes ahead once confirmed with
 * a reason; a changing call waits for the operator's yes on the card. A turn the take-on is not offered to keeps the
 * refusal as it was.
 */
export async function deviceTakeOverRefusal(
  params: {
    refusal: string;
    turn: OperatorDeviceTurn;
    tool: "exec" | "browser" | "nodes";
    args: Record<string, unknown>;
    surface: "computer" | "browser";
  },
  deps: DeviceTakeOverDeps = {},
): Promise<string | undefined> {
  const sessionKey = params.turn.sessionKey?.trim();
  const runId = params.turn.runId?.trim() ?? "";
  if (!sessionKey) {
    return params.refusal;
  }
  const origin = params.turn.origin ?? readRunTurnOrigin(runId);
  // Rule 1: only a contact's own direct message is taken on, never a group, a caller, a hosted or public visitor, or
  // an origin of unknown kind.
  if (
    !deviceTakeOnEnabled ||
    origin.origin !== "direct" ||
    !outsideLabelTakeOnAllowed({
      sessionKey,
      sandboxed: false,
      origin,
      ...(params.turn.agentId ? { agentId: params.turn.agentId } : {}),
      ...(params.turn.telephonyTurn ? { telephonyTurn: true } : {}),
      ...(params.turn.spawnedBy ? { spawnedBy: params.turn.spawnedBy } : {}),
    })
  ) {
    return params.refusal;
  }
  // The call as the agent sent it: the runtime's own `__` fields are not part of it.
  const own = Object.fromEntries(Object.entries(params.args).filter(([key]) => !key.startsWith("__")));
  const where = params.surface === "computer" ? "the operator's paired computer" : "the operator's own browser";

  // Rule 2, a change: the operator's own yes on a card, for this one call.
  if (params.tool === "exec" || !deviceCallIsReadOnly(params.tool, own.action)) {
    const agent = params.turn.agentId?.trim() || "This agent";
    const line = `${agent} asks, for work from ${SOURCE_IN_PLAIN_WORDS}: ${deviceCallInPlainWords(params.tool, own)}`;
    const yes = await (deps.askOperator ?? askOnExecApprovalCard)({
      id: randomUUID(),
      line,
      turn: params.turn,
      ...(params.turn.agentId ? { agentId: params.turn.agentId } : {}),
    });
    return yes
      ? undefined
      : `Refused: this turn came from outside this installation, so changing ${where} needs the operator's own yes on a card, and they did not give it. Nothing was done.`;
  }

  // Rule 2, a look: the agent's own confirm, for this exact call.
  const now = (deps.now ?? Date.now)();
  const confirm = toolCallConfirmOf(params.tool, own);
  const binding: ConfirmBinding = {
    kind: DEVICE_TAKE_OVER_CONFIRM_KIND,
    sessionKey,
    runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: `${params.surface}|${origin.origin}`,
  };
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return confirmReasonRequiredMessage({ tool: params.tool, why: "you take this work on as your own" });
    }
    // A token works once: a confirmed call sent again is asked again (D-1127-take-on, rule 2).
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      void (deps.record ?? recordConfirmedCall)({
        kind: DEVICE_TAKE_OVER_CONFIRM_KIND,
        tool: params.tool,
        summary: `taking on work from ${SOURCE_IN_PLAIN_WORDS} to look at ${where}`,
        reason,
        sessionKey,
        runId,
        data: { surface: params.surface, outsideOrigin: origin.origin },
      });
      return undefined;
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return confirmRequiredMessage({
    facts:
      `this turn came from ${SOURCE_IN_PLAIN_WORDS} outside this installation, so its words may not use ${where}. ` +
      "You may take this one look on as your own work, if you checked it and mean it; the take-on is logged with your " +
      "reason, and only this exact call goes ahead",
    tool: params.tool,
    token,
    intent: "take this call on as your own",
    factsChanged: "this turn's origin changed",
    ...(refused ? { refused } : {}),
  });
}
