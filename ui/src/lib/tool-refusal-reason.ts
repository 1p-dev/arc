/**
 * Plain-language refusal / confirmation-required classifier for failed tool
 * results shown in the chat progress log.
 *
 * `extractToolRefusal` is only called for tool results that already ended as
 * errors (`isError` or a `tools_load` error envelope), never for normal
 * successful tool output. `extractStoppedCommand` reads the one result that is
 * not an error and still did not run: a command held for confirmation.
 */

export type ToolRefusalKind = "confirm_required" | "refused";

export interface ToolRefusalInfo {
  kind: ToolRefusalKind;
  reason: string;
}

const MAX_RESULT_JSON_CHARS = 32_768;
const CONFIRM_TOKEN_RE = /confirm-[A-Za-z0-9_-]+/g;
const CONFIRM_RETRY_TAIL_RE =
  /\s+(?:If you mean to [^.]*?, send the same|Repeat the exact path to confirm:|Send the same \S+ call again with)[\s\S]*$/i;
const LEADING_CODE_PREFIX_RE = /^([a-z][a-z0-9_.:-]{1,63}):\s+/;

const REFUSAL_CODE_RE =
  /(?:^|_)(?:denied|forbidden|unauthori[sz]ed|not_allowed|blocked|refused|owner_only|operator_only|main_agent_only|protected_path|not_yours|other_project|kind_use_only|captured_write_only|another_agent|another_project|access_required|outside_routing_off|turned_off|disabled_provider|disabled_model_for_kind|disabled_capability_for_pool|unavailable_for_agent|excluded_by_design|sandboxed|coding_profile)(?:$|_)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase().replace(/-/g, "_");
  return trimmed && !/\s/.test(trimmed) ? trimmed : undefined;
}

function isConfirmRequiredCode(code: string | undefined, status: string | undefined): boolean {
  if (status === "confirm_required") return true;
  if (!code) return false;
  return (
    code === "confirm_required" ||
    code === "confirm_reason_required" ||
    code === "confirmation_required" ||
    code.endsWith("_confirm_required") ||
    code.endsWith("_confirmation_required")
  );
}

function parseRecords(result: unknown): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const push = (candidate: unknown) => {
    if (!isPlainObject(candidate)) return;
    records.push(candidate);
    if (isPlainObject(candidate.details)) {
      records.push(candidate.details);
    }
  };
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}") && trimmed.length <= MAX_RESULT_JSON_CHARS) {
      try {
        push(JSON.parse(trimmed));
      } catch {
        // Not a JSON refusal envelope.
      }
    }
    return records;
  }
  push(result);
  return records;
}

function cleanReasonText(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  const prefixMatch = LEADING_CODE_PREFIX_RE.exec(text);
  if (prefixMatch && prefixMatch[1].includes("_")) {
    text = text.slice(prefixMatch[0].length).trim();
  }
  text = text.replace(CONFIRM_RETRY_TAIL_RE, "").trim();
  text = text.replace(CONFIRM_TOKEN_RE, "").replace(/\s+/g, " ").trim();
  return text;
}

/** The text of a result: as history holds it, or inside the raw result object while a turn is live. */
function resultText(result: unknown): string {
  let value = result;
  if (typeof value === "string") {
    if (!value.startsWith('{"content":')) return value;
    try {
      value = JSON.parse(value);
    } catch {
      return "";
    }
  }
  if (!isPlainObject(value) || !Array.isArray(value.content)) return "";
  return value.content
    .map((block) => (isPlainObject(block) && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

/**
 * The reason a command was held for confirmation instead of running, or null
 * for any other result. The runtime answers with one lead line and then its
 * facts as JSON, to the end (`runtime/src/agents/exec-confirm/result.ts`), and
 * the facts name the command they are about. All of it has to match the call,
 * so a command that prints such an answer, from a log or a file, is still an
 * ordinary command that ran.
 */
export function extractStoppedCommand(result: unknown, command: unknown): ToolRefusalInfo | null {
  if (typeof command !== "string" || !command) return null;
  // Read on every frame of a running reply, so a long output is not parsed to be told it is not one of these.
  if (typeof result === "string" && !result.includes("confirm-required")) return null;
  const text = resultText(result);
  const leadEnd = text.indexOf("\n");
  if (leadEnd < 0 || !text.startsWith("This is a ")) return null;
  let facts: unknown;
  try {
    facts = JSON.parse(text.slice(leadEnd + 1));
  } catch {
    return null;
  }
  if (!isPlainObject(facts) || facts.status !== "confirm-required" || facts.command !== command) return null;
  if (!isPlainObject(facts.confirm) || typeof facts.confirm.token !== "string") return null;
  const reason = `This is a ${String(facts.classLabel)}, so it did not run and nobody was asked.`;
  return text.startsWith(reason) ? { kind: "confirm_required", reason } : null;
}

export function extractToolRefusal(result: unknown): ToolRefusalInfo | null {
  const records = parseRecords(result);
  if (records.length === 0) return null;

  let status: string | undefined;
  let errorCode: string | undefined;
  let reasonCode: string | undefined;
  let markedRefusal = false;
  let rawMessage: string | undefined;

  for (const record of records) {
    if (record.refusal === true) markedRefusal = true;
    if (!status && typeof record.status === "string" && record.status.trim()) {
      status = normalizeCode(record.status);
    }
    if (!errorCode) {
      const nestedErr = record.error;
      const rawCode =
        typeof record.code === "string"
          ? record.code
          : isPlainObject(nestedErr) && typeof nestedErr.code === "string"
            ? nestedErr.code
            : typeof nestedErr === "string" && !/\s/.test(nestedErr.trim())
              ? nestedErr
              : undefined;
      errorCode = normalizeCode(rawCode);
    }
    if (!reasonCode && typeof record.reason === "string" && !/\s/.test(record.reason.trim())) {
      reasonCode = normalizeCode(record.reason);
    }
    if (!rawMessage) {
      if (typeof record.message === "string" && record.message.trim()) {
        rawMessage = record.message;
      } else if (typeof record.detail === "string" && record.detail.trim()) {
        rawMessage = record.detail;
      } else if (typeof record.error === "string" && record.error.trim() && /\s/.test(record.error.trim())) {
        rawMessage = record.error;
      } else if (typeof record.reason === "string" && record.reason.trim() && /\s/.test(record.reason.trim())) {
        rawMessage = record.reason;
      }
    }
  }

  const specificCode =
    errorCode === "access_denied" && reasonCode ? reasonCode : (errorCode ?? reasonCode);

  let kind: ToolRefusalKind | null = null;
  if (isConfirmRequiredCode(specificCode, status)) {
    kind = "confirm_required";
  } else if (
    status === "forbidden" ||
    status === "denied" ||
    markedRefusal ||
    (specificCode !== undefined && REFUSAL_CODE_RE.test(specificCode))
  ) {
    kind = "refused";
  }

  if (!kind || !rawMessage) return null;
  const reason = cleanReasonText(rawMessage);
  if (!reason) return null;
  return { kind, reason };
}
