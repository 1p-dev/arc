import { randomUUID } from "node:crypto";
import { resolveShownDeviceName } from "../../../shared/device-name.js";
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
import { listNodes, resolveNodeIdFromList } from "../nodes-utils.js";
import { insideSessionMayDrive } from "./inside-session.js";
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

/**
 * Where credentials live (the Arc lead, 27 Nov 2026 13:11, under Frank's away mode): reading one there sends his secrets
 * back into a contact's turn, which "look" did not mean, so it waits for his card like a change. Matched on any part of
 * the path, in any case: a folder (or file) of that name anywhere, and the browser stores by their path.
 */
const SECRET_PATH_PARTS: ReadonlySet<string> = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".1p",
  ".player-one",
  ".config",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".claude",
  ".codex",
  ".gemini",
  ".cursor",
  "keychains",
  "keyrings",
  "credentials",
  "protect",
  "vault",
]);
const SECRET_PATH_SEQUENCES: readonly string[] = [
  "google/chrome",
  "chromium",
  "bravesoftware",
  "microsoft/edge",
  "mozilla/firefox",
  ".mozilla",
  "library/cookies",
  "1password",
  "bitwarden",
  "keepass",
  "lastpass",
  // VS Code's (and its forks') secret store.
  "code/user/globalstorage",
  "code - insiders/user/globalstorage",
  "cursor/user/globalstorage",
];
const SECRET_FILE_NAMES =
  /^(\.env(\..*)?|cookies(-journal)?|login data(-journal)?|web data|local state|key[34]\.db|logins\.json|cert9\.db|\.?[^/]*_history(\.txt)?|\.history|.*\.(pem|key|p12|pfx|kdbx|keychain(-db)?))$/u;
/** A Windows 8.3 short name (`SSH~1`): which long name it stands for cannot be told here, so it is treated as one. */
const SHORT_NAME = /~\d+$/u;

/** Pure. Whether a path names a place credentials are kept (`SECRET_PATH_PARTS`), or a file of them. */
export function pathHoldsSecrets(path: unknown): boolean {
  if (typeof path !== "string" || !path.trim()) {
    return false;
  }
  const parts = path
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\/gu, "/")
    .split("/")
    // Windows opens `.ssh.` and `.ssh ` as `.ssh`, and `id_rsa:stream` as a stream of `id_rsa`: match what it opens.
    .map((part, index) => (index === 0 ? part : part.replace(/:.*$/u, "")).trim().replace(/[. ]+$/u, ""))
    .filter((part) => part !== "");
  const joined = `/${parts.join("/")}/`;
  return (
    parts.some((part) => SECRET_PATH_PARTS.has(part) || SECRET_FILE_NAMES.test(part) || SHORT_NAME.test(part)) ||
    SECRET_PATH_SEQUENCES.some((sequence) => joined.includes(`/${sequence}/`))
  );
}

/**
 * Pure. Whether a look must still wait for the card: it reads where credentials live, or lists hidden files, which
 * shows where they are anywhere it lists.
 */
export function deviceLookNeedsCard(tool: string, args: Record<string, unknown>): boolean {
  if (tool !== "nodes") {
    return false;
  }
  const action = text(args.action);
  if (action === "fs_list") {
    return args.includeHidden === true || pathHoldsSecrets(args.path);
  }
  return (action === "fs_read" || action === "fs_stat") && pathHoldsSecrets(args.path);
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

/** Pure. A call's value as text: a string as given, a list of words as a command line, anything else as JSON. */
function rawOf(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
    // A word with a space or a quote in it is shown quoted, so the words stay told apart.
    return value.map((part) => (part === "" || /[\s"'\\]/u.test(part) ? JSON.stringify(part) : part)).join(" ");
  }
  try {
    return JSON.stringify(value) ?? `(a ${typeof value} that cannot be shown)`;
  } catch {
    return "(a value that cannot be shown)";
  }
}

/** The outside values one card quotes, each shown whole: in the sentence, or after it when too long for the sentence. */
class CardQuotes {
  readonly details: string[] = [];
  quote(value: unknown, what: string): string {
    const raw = rawOf(value);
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

/**
 * Pure. What will happen, in the operator's words, for the card; every outside value shown whole (`visibleOnCard`).
 * `computer` is the name the operator sees for the computer the call will reach, as its tool resolves it, when known.
 */
export function deviceCallInPlainWords(
  tool: string,
  args: Record<string, unknown>,
  computer?: { shown?: string },
): string {
  const q = new CardQuotes();
  const line = sentenceOf(tool, args, q, computer);
  return q.details.length > 0 ? `${line}. Details: ${q.details.join("; ")}` : line;
}

function computerOf(args: Record<string, unknown>, q: CardQuotes, computer?: { shown?: string }): string {
  if (computer?.shown?.trim()) {
    return q.quote(computer.shown, "computer");
  }
  const named = text(args.node) ?? text(args.nodeId);
  // Not found in the paired list: the agent's own word for it, said to be theirs.
  return named ? `the computer the agent called ${q.quote(named, "computer")}` : "your paired computer";
}

/** The browser act request: `request`, or the older flat fields on the call itself. */
function actRequestOf(args: Record<string, unknown>): Record<string, unknown> {
  const request = args.request;
  return request && typeof request === "object" && !Array.isArray(request)
    ? (request as Record<string, unknown>)
    : args;
}

function sentenceOf(tool: string, args: Record<string, unknown>, q: CardQuotes, computer?: { shown?: string }): string {
  const on = computerOf(args, q, computer);
  if (tool === "exec") {
    return `Run this command on ${on}: ${q.quote(args.command, "command")}`;
  }
  const action = text(args.action);
  if (tool === "browser") {
    const url = text(args.targetUrl) ?? text(args.url);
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
        return actSentence(actRequestOf(args), q, on);
      case "upload":
        return `Upload ${q.quote(args.paths, "files")} into the page in your browser on ${on}`;
      default:
        return `Use your browser on ${on} (${q.quote(action, "action")})`;
    }
  }
  switch (action) {
    case "input_click": {
      const at = placeOf(args.element, args.find, args.x, args.y, q);
      return `Click${at ? ` ${at}` : ""} in the focused window on ${on}`;
    }
    case "input_drag":
      return (
        `Drag from ${placeOf(args.fromElement, undefined, xOf(args.from), yOf(args.from), q, "")?? "the pointer"} ` +
        `to ${placeOf(args.toElement, undefined, xOf(args.to), yOf(args.to), q, "")?? "(no place given)"} in the focused window on ${on}`
      );
    case "input_scroll": {
      const by = [args.dx, args.dy].some((n) => typeof n === "number") ? ` by ${q.quote({ dx: args.dx, dy: args.dy }, "amount")}` : "";
      const at = placeOf(args.element, args.find, undefined, undefined, q);
      return `Scroll${at ? ` ${at}` : ""}${by} in the focused window on ${on}`;
    }
    case "input_type":
      return `Type ${q.quote(args.text, "text")} into the focused window on ${on}`;
    case "input_key":
      return `Press ${q.quote(args.keys, "keys")} in the focused window on ${on}`;
    case "input_steps":
      return `Carry out these clicks and keystrokes on ${on}: ${q.quote(stepsInWords(args.steps), "steps")}`;
    case "run":
      return `Run this command on ${on}: ${q.quote(args.command, "command")}`;
    case "invoke":
      return (
        `Run this command on ${on}: ${q.quote(args.invokeCommand ?? args.command, "command")}, ` +
        `with ${q.quote(args.invokeParamsJson ?? "{}", "parameters")}`
      );
    case "fs_write":
      return `${args.append === true ? "Add to" : "Write"} the file ${q.quote(args.path, "path")} on ${on}: ${q.quote(args.content, "content")}`;
    case "fs_read":
      return `Read the file ${q.quote(args.path, "path")} on ${on}`;
    case "fs_list":
      return `List ${q.quote(args.path, "path")}${args.includeHidden === true ? ", hidden files included," : ""} on ${on}`;
    default:
      return `Do ${q.quote(action, "action")} on ${on}`;
  }
}

function actSentence(request: Record<string, unknown>, q: CardQuotes, on: string): string {
  const kind = text(request.kind);
  const goal = text(request.goal);
  if (goal) {
    return `Carry out this task in your browser on ${on}: ${q.quote(goal, "task")}`;
  }
  switch (kind) {
    case "type":
      return `Type ${q.quote(request.text, "text")} into the page in your browser on ${on}`;
    case "fill":
      return `Fill in the page in your browser on ${on}: ${q.quote(request.fields, "fields")}`;
    case "press":
      return `Press ${q.quote(request.key, "keys")} in the page in your browser on ${on}`;
    case "select":
      return `Choose ${q.quote(request.values, "choices")} in the page in your browser on ${on}`;
    case "evaluate":
      return `Run this script in the page on ${on}: ${q.quote(request.fn, "script")}`;
    default: {
      const steps = Array.isArray(request.steps) ? stepsInWords(request.steps) : undefined;
      return steps
        ? `Carry out these steps in the page in your browser on ${on}: ${q.quote(steps, "steps")}`
        : `Click or act on the page in your browser on ${on}${kind ? ` (${q.quote(kind, "kind")})` : ""}`;
    }
  }
}

function xOf(point: unknown): unknown {
  return point && typeof point === "object" ? (point as { x?: unknown }).x : undefined;
}

function yOf(point: unknown): unknown {
  return point && typeof point === "object" ? (point as { y?: unknown }).y : undefined;
}

/** Where a click or drag lands, as the call says: the element it names, what it finds, or the point. */
function placeOf(
  element: unknown,
  find: unknown,
  x: unknown,
  y: unknown,
  q: CardQuotes,
  pointWord = "at ",
): string | undefined {
  if (element !== undefined && element !== null && rawOf(element)?.trim()) {
    return q.quote(element, "element");
  }
  if (find !== undefined && find !== null && rawOf(find)?.trim()) {
    return q.quote(find, "element");
  }
  if (typeof x === "number" && typeof y === "number") {
    return `${pointWord}${x},${y}`;
  }
  return undefined;
}

/** Pure. A list of input steps in words: each step's kind, and what it types, presses or chooses. */
function stepsInWords(steps: unknown): string | undefined {
  if (!Array.isArray(steps)) {
    return undefined;
  }
  return steps
    .map((step) => {
      if (!step || typeof step !== "object") {
        return rawOf(step) ?? "?";
      }
      const s = step as Record<string, unknown>;
      const said = rawOf(s.text) ?? rawOf(s.keys) ?? rawOf(s.key) ?? rawOf(s.values) ?? rawOf(s.find);
      return `${rawOf(s.kind) ?? "step"}${said !== undefined ? ` ${JSON.stringify(said)}` : ""}`;
    })
    .join(", ");
}

/** Who the work came from, in plain words: rule 1 lets only a contact's own direct message through. */
const SOURCE_IN_PLAIN_WORDS = "a contact's direct message";

export type DeviceTakeOverDeps = {
  now?: () => number;
  record?: typeof recordConfirmedCall;
  /** The operator's answer on the card: true for yes. The exec approval card by default. */
  askOperator?: (ask: { id: string; line: string; turn: OperatorDeviceTurn; agentId?: string }) => Promise<boolean>;
};

/** The sessions with a take-on card waiting for the operator: one at a time each, so no session floods them. */
const cardsWaiting = new Set<string>();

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
    /**
     * The name the operator sees for the computer this call will actually reach, as the tool itself resolves it (the
     * bound node, the configured host, the one Sidekick picks); undefined when it cannot be told.
     */
    computerName?: () => Promise<string | undefined>;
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
    // A coding harness's own session never reaches the paired computer through Arc, the operator's turns there
    // included (`insideSessionMayDrive`), so a contact's work relayed into one does not either.
    !insideSessionMayDrive(sessionKey) ||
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
  // A look where credentials live waits for the card too: his secrets are not a look (the Arc lead, 13:11).
  if (
    params.tool === "exec" ||
    !deviceCallIsReadOnly(params.tool, own.action) ||
    deviceLookNeedsCard(params.tool, own)
  ) {
    if (cardsWaiting.has(sessionKey)) {
      return "Refused: a card from this session is already waiting for the operator's answer. Wait for it, then ask again. Nothing was done.";
    }
    cardsWaiting.add(sessionKey);
    let yes = false;
    try {
      const agent = params.turn.agentId?.trim() || "This agent";
      const shown = await params.computerName?.().catch(() => undefined);
      const words = deviceCallInPlainWords(params.tool, own, shown ? { shown } : undefined);
      yes = await (deps.askOperator ?? askOnExecApprovalCard)({
        id: randomUUID(),
        line: `${agent} asks, for work from ${SOURCE_IN_PLAIN_WORDS}: ${words}`,
        turn: params.turn,
        ...(params.turn.agentId ? { agentId: params.turn.agentId } : {}),
      });
    } finally {
      cardsWaiting.delete(sessionKey);
    }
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
