/**
 * Refusal or fault? One owner for the distinction, for every consumer of it.
 *
 * A tool call can end badly in two quite different ways, and the platform must
 * not treat them alike.
 *
 * A FAULT is something going wrong: a thrown bug, a timeout, an `UNAVAILABLE`.
 * It belongs at error level in the journal, and it is the shape the agent has
 * something to learn from.
 *
 * A REFUSAL is the platform doing its job: an `INVALID_REQUEST` on arguments
 * that are not askable, a coded guard (`owner_only`, `kind_use_only`,
 * `access_denied`, `not_found`), a tool this agent's policy does not include,
 * or a name that is not a tool at all. The answer is correct, the sentence
 * already carries the remedy, and nothing about it is a defect to record.
 *
 * The log level took this distinction first (0.3.208, after an honest refusal
 * read as a fault in an ai.host.example.com census, twice). The 0.3.208 shakedown then
 * found the other consumer had never been told: the save_memory nudge -- the
 * "distil the failure ... call save_memory" banner -- fired on the Vault's
 * `kind_use_only` refusal, on a `tools_load` `owner_only`, on a
 * `channel_pairing` INVALID_REQUEST and on a name that is not a tool
 * (abnormality 2), pointing the agent at a durable memory write every time the
 * platform answered correctly. Two 0.3.206 coordinator notes came from exactly
 * that.
 *
 * So the vocabulary lives here once and both read it.
 */

import { ErrorCodes } from "../../gateway/protocol/schema/error-codes.js";

/**
 * Did the gateway refuse the ARGUMENTS rather than fail at the work?
 *
 * `INVALID_REQUEST` is the runtime's answer to a caller who asked for something
 * that is not askable -- `channel_pairing` with `channel: "telegram"` on a
 * tenant configured for WhatsApp and Discord answers
 * `Invalid channel: telegram (expected one of: whatsapp, discord)`. The
 * sentence is correct and the tool behaved correctly; only the model's argument
 * was wrong.
 *
 * `gatewayCode` is how a refusal's code reaches a caller (`gateway/client.ts`,
 * `gateway/server-plugins.ts`), read structurally because the error class it
 * rides on is not exported.
 */
export function isGatewayInvalidRequestRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return (err as { gatewayCode?: unknown }).gatewayCode === ErrorCodes.INVALID_REQUEST;
}

/**
 * The field the tool-execution boundary stamps on a refusal's result envelope.
 *
 * A thrown gateway refusal is flattened to `{status:"error", tool, error:
 * <sentence>}` before any downstream reader sees it, and the `gatewayCode` the
 * classifier above reads does not survive that. Carrying the verdict on the
 * envelope is what lets a reader that never sees the thrown error -- the
 * save_memory nudge -- reuse the same classification rather than re-deriving it
 * from the sentence.
 */
export const TOOL_REFUSAL_RESULT_FIELD = "refusal" as const;

/**
 * Coded refusals: the platform answering a question it is entitled to answer
 * no to. Every one of these carries its own remedy in the same result, so a
 * durable memory note about it is noise at best and a contradiction of the
 * product contract at worst.
 *
 * `not_found` is here as the resource probe it is; the `unavailable_for_agent`
 * / `excluded_by_design` / `unknown_*` names are `tools_load`'s verdicts for
 * "your policy does not include this tool" and "that is not a tool", both of
 * which the shakedown watched raise the banner.
 */
export const PLATFORM_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "owner_only",
  "kind_use_only",
  "access_denied",
  "not_found",
  "unavailable_for_agent",
  "excluded_by_design",
  "unknown_tool",
  "unknown_toolset",
]);

/** Codes arrive spelled both ways (`not-found`, `NOT_FOUND`); read one shape. */
export function isPlatformRefusalCode(code: unknown): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const normalized = code.trim().toLowerCase().replace(/-/g, "_");
  return normalized.length > 0 && PLATFORM_REFUSAL_CODES.has(normalized);
}

/**
 * The coded refusal a RETURNED result carries, if it is one.
 *
 * The throw path already has its verdict: `isGatewayInvalidRequestRefusal` reads
 * the thrown error and the boundary stamps `refusal: true` on the envelope it
 * builds. A tool that RETURNS `{status:"error", error:"owner_only", ...}` never
 * throws, so nothing stamped it, and the int-7 probe of mai watched the
 * save_memory nudge fire on all three of `tools_load`'s `owner_only` refusals
 * (`.local/next-stage/mai-probe-int7.md`, abnormality 2) -- the platform
 * answering correctly, and the agent told to distil the answer into a durable
 * memory note each time.
 *
 * So the return path gets the same reading, from the same vocabulary.
 *
 * TWO envelope shapes say "this failed", because two families of tools write
 * them: `{status:"error", ...}` (the shape `tools_load` and the tool boundary
 * produce) and `{ok:false, ...}` (the shape `oc-vault-tool.results.ts` produces
 * by hand). Only the first was read until int-8, so the Vault's live refusal --
 * `{"ok":false,"error":"access_denied","reason":"kind_use_only"}`, no `status`
 * key at all -- classified as a fault and raised the save_memory nudge
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 3).
 *
 * Within either shape the code sits in `error`, in `code`, or nested under
 * `error.code`, and the Vault puts the specific verdict in `reason` beside the
 * generic code in `error`, so `reason` is read as a fallback. Anything that is
 * neither shape, and any code outside `PLATFORM_REFUSAL_CODES`, is not a
 * refusal and this returns nothing rather than guessing.
 */
export function readPlatformRefusalCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const statusSaysError = typeof record.status === "string" && record.status.trim().toLowerCase() === "error";
  const okSaysError = record.ok === false;
  if (!statusSaysError && !okSaysError) {
    return undefined;
  }
  const nested = record.error;
  const code =
    typeof record.code === "string"
      ? record.code
      : nested && typeof nested === "object" && typeof (nested as { code?: unknown }).code === "string"
        ? (nested as { code: string }).code
        : typeof nested === "string"
          ? nested
          : undefined;
  if (code !== undefined && isPlatformRefusalCode(code)) {
    return code;
  }
  return isPlatformRefusalCode(record.reason) ? (record.reason as string) : undefined;
}

/**
 * A refusal envelope is not always beside its text. Some tools build their
 * result by hand -- `content: [{type:"text", text: JSON.stringify(payload)}]`
 * and no `details` at all (`oc-vault-tool.results.ts` is the shape the probe
 * read on the Vault's `kind_use_only` refusal) -- so the only copy of the code
 * that reaches a reader downstream is the serialised JSON in the text block.
 *
 * Read that too, off the same vocabulary, so the classification does not depend
 * on which result helper a tool author happened to use. Bounded and
 * non-throwing: only a block that is itself a JSON object is parsed, and only
 * up to a size no refusal envelope comes near.
 */
const MAX_REFUSAL_TEXT_CHARS = 16_384;

export function readPlatformRefusalCodeFromText(text: unknown): string | undefined {
  if (typeof text !== "string") {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}") || trimmed.length > MAX_REFUSAL_TEXT_CHARS) {
    return undefined;
  }
  try {
    return readPlatformRefusalCode(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

/** Did the tool-execution boundary already classify this envelope as a refusal? */
export function isMarkedToolRefusal(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object") {
    return false;
  }
  return (envelope as Record<string, unknown>)[TOOL_REFUSAL_RESULT_FIELD] === true;
}
