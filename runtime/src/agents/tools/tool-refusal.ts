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
 * The same field, on a THROWN refusal.
 *
 * The return path and the throw path had different amounts of vocabulary. A
 * tool that RETURNS a coded refusal is stamped by `markReturnedRefusal`; a tool
 * that THROWS one carried a verdict only when it was a gateway
 * `INVALID_REQUEST`, which `isGatewayInvalidRequestRefusal` reads structurally.
 * Every other deliberate refusal the platform throws reached the boundary as a
 * bare `Error` and was indistinguishable from a bug.
 *
 * The 0.3.212 shakedown of ai.host.example.com (abnormality 2, and its re-read 2) is
 * that gap seen live: `exec denied: reading another process's environment or
 * memory needs the process inspection grant for this agent; a request has been
 * sent to the operator` is the platform answering correctly and telling the
 * agent what happens next -- and it rendered the full save_memory banner,
 * because `enforceProcessInspectionGrant` throws a plain `Error` and the
 * boundary flattens it to `{status:"error", tool:"exec", error:<sentence>}`
 * with no code anywhere in it. `markReturnedRefusal` is on the RETURN path and
 * never saw it at all.
 *
 * So the throw path gets a mark of its own, read the same way `gatewayCode` is
 * -- structurally, so an error copied or re-thrown across a module boundary
 * still reads as one, and so a producer never has to reach for a class it
 * cannot see. It is deliberately NOT a sentence match: re-deriving the verdict
 * from output shape is how this defect came back three times.
 */
export const TOOL_REFUSAL_ERROR_FIELD = "platformRefusal" as const;

/**
 * The error a deliberate platform refusal is thrown as.
 *
 * Use it wherever the platform is saying no on purpose -- a policy, a missing
 * grant, an operator denial, a shape the mediator cannot make safe -- and the
 * sentence already tells the caller what to do instead. A bug, a timeout or a
 * subsystem that failed is still a plain `Error`, and still a fault.
 */
export class PlatformRefusalError extends Error {
  readonly [TOOL_REFUSAL_ERROR_FIELD] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PlatformRefusalError";
  }
}

/** Was this thrown as a deliberate refusal? Read structurally; see the field. */
export function isThrownPlatformRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return (err as Record<string, unknown>)[TOOL_REFUSAL_ERROR_FIELD] === true;
}

/**
 * Coded refusals: the platform answering a question it is entitled to answer
 * no to. Every one of these carries its own remedy in the same result, so a
 * durable memory note about it is noise at best and a contradiction of the
 * product contract at worst.
 *
 * THIS LIST IS THE FALLBACK, NOT THE MECHANISM. A refusal this runtime builds
 * is marked at birth -- thrown as `PlatformRefusalError`, or returned through
 * `registry/tool-result.ts`'s `toolRefusalResult` -- and every downstream
 * reader honours the mark without consulting a vocabulary at all. Making the
 * list the mechanism is what kept this defect alive: five commits taught it one
 * more producer each (`d1bd0f67a`, `39367d8d3` / `db1f144b6`, `c1f3f4de6`,
 * `24ca5c197`) and the mai probe of 0.3.213 found the sixth still waiting
 * (abnormality 1: `protected_path`, from the Workspace structural guard).
 *
 * What the list is still FOR: an envelope this runtime did not build -- a
 * plugin tool's result, the Vault's `reason` beside a generic `error` -- and
 * the producers that pre-date the mark. The guard beside this module derives
 * both halves from the source, so the list cannot fall behind the producers
 * silently; see `tool-refusal.platform-codes.test.ts`.
 *
 * `not_found` is here as the resource probe it is; the `unavailable_for_agent`
 * / `excluded_by_design` / `unknown_*` names are `tools_load`'s verdicts for
 * "your policy does not include this tool" and "that is not a tool", both of
 * which the shakedown watched raise the banner. `invalid_argument` and
 * `missing_argument` are the same tool's answers to a call it cannot read
 * (`toolset` passed for `toolsets`, neither array passed at all) -- argument
 * refusals of the `invalid_request` family, and the guard test beside this
 * module is what found them still classified as faults.
 */
export const PLATFORM_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_argument",
  "missing_argument",
  "owner_only",
  "kind_use_only",
  "access_denied",
  "not_found",
  "unavailable_for_agent",
  "excluded_by_design",
  "unknown_tool",
  "unknown_toolset",
  // ── The Workspace authority guards. `structuralPathRefusal` and its siblings
  // in `workspaces/tools/` are the producer the 0.3.213 probe caught rendering
  // the full banner: the platform refusing a write to a protected structural
  // tree, with `save_memory` named in its own remedy sentence. They now mark
  // their results as well; the codes are here so a copy of the same envelope
  // arriving unmarked -- the plugin's module graph reaches these tools through
  // `easy/plugin-sdk/easy-workspaces` -- reads the same way.
  "protected_path",
  "flowdown_compile_plan_locked",
  "workspace_delete_confirm_required",
  "cloud_sync_folder_shadowed",
  "workspace_mount_capacity_blocked",
  "workspace_mount_capacity_confirmation_required",
  // The rest of what those same tools answer no to, read message by message:
  // an argument the tool cannot act on, or a resource it looked for and did not
  // find. Each names the remedy in its own sentence ("Use workspace_write_file
  // to create a new file", "pass replace_all:true", "Use workspace_cloud_status
  // to list mounts"), which is the definition at the top of this file.
  "missing_path",
  "missing_content",
  "missing_old_string",
  "missing_new_string",
  "missing_workspace_id",
  "invalid_path",
  "invalid_params",
  "empty_old_string",
  "noop",
  "not_unique",
  "file_not_found",
  "file_too_large_to_edit",
  "not_a_file",
  "connect_session_not_found",
  "mount_not_found",
  "provider_not_configured",
  "unsupported_provider",
  // `oc_vault_manage`: the item is referenced, so it is not deletable. A
  // deliberate no with the reference list in the same result.
  "item_in_use",
  // `models`: the tool reaches every active agent since 2026-09-09 so that any
  // of them can pick its own model, but three of its actions (ignore /
  // unignore / set_effort_default) change the whole instance and stay the main
  // agent's. The refusal names who to ask, which is the definition at the top
  // of this file; it is marked at birth by `toolRefusalResult` as well, and is
  // here so a copy of the same envelope arriving unmarked reads alike.
  "main_agent_only",
  // ── Absorbed from `memory/turn-failures.ts`, which kept a SECOND list of the
  // same fact (`EXPLORATORY_ERROR_CODES`) and a sentence regex beside it. Two
  // owners for one distinction is the habitat this defect kept coming back in:
  // a producer taught to one list stayed unknown to the other. One owner now,
  // and the nudge reads it.
  "invalid_status",
  "blocked",
  "local_media_path_not_allowed",
  "workspace_media_reference_invalid",
  "workspace_media_access_denied",
  "invalid_workspace_path",
]);

/**
 * The other half of the vocabulary: coded answers that ARE faults.
 *
 * A code that is in neither set is unclassified, and unclassified is how this
 * defect kept coming back -- five times, each time by teaching the detector one
 * more output shape or one more producer after a live probe found it. The guard
 * test beside this module walks `runtime/src` itself, enumerates the coded
 * refusal producers it finds, and fails when a code one of them emits belongs to
 * neither set, so a newly added code in the guarded producers has to be called a
 * refusal or a fault before it ships rather than silently becoming a fault by
 * default. The producers it enumerates are named there, and it fails when the
 * enumeration finds fewer than it did.
 */
export const PLATFORM_FAULT_CODES: ReadonlySet<string> = new Set([
  "no_session",
  "no_agent",
  "load_failed",
  "vault_unavailable",
  // `oc_vault_manage`: the check itself failed, which is a fault, unlike
  // `item_in_use` beside it -- a deliberate no with the remedy in the sentence.
  "reference_check_failed",
  // The Workspace file and cloud tools. Every one of these is a subsystem that
  // failed on the tool's behalf (a read, a write, a sync, a mount), which is
  // exactly the shape the save_memory nudge exists for.
  "read_failed",
  "workspace_read_file_failed",
  "workspace_write_file_failed",
  "workspace_edit_file_failed",
  "workspace_delete_file_failed",
  "workspace_move_file_failed",
  "workspace_list_files_failed",
  "workspace_search_failed",
  "workspace_show_failed",
  "workspace_preview_failed",
  "workspace_get_failed",
  "workspace_list_failed",
  "workspace_update_failed",
  "workspace_delete_failed",
  "workspace_cloud_attach_failed",
  "workspace_cloud_browse_failed",
  "workspace_cloud_connect_failed",
  "workspace_cloud_connect_status_failed",
  "workspace_cloud_detach_failed",
  "workspace_cloud_history_failed",
  "workspace_cloud_mkdir_failed",
  "workspace_cloud_status_failed",
  "workspace_cloud_sync_failed",
]);

/** Normalised the same way as `isPlatformRefusalCode`; see the note there. */
export function isPlatformFaultCode(code: unknown): boolean {
  return typeof code === "string" && PLATFORM_FAULT_CODES.has(normalizeRefusalCode(code));
}

/** Codes arrive spelled both ways (`not-found`, `NOT_FOUND`); read one shape. */
export function isPlatformRefusalCode(code: unknown): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const normalized = normalizeRefusalCode(code);
  return normalized.length > 0 && PLATFORM_REFUSAL_CODES.has(normalized);
}

function normalizeRefusalCode(code: string): string {
  return code.trim().toLowerCase().replace(/-/g, "_");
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

/** The text of every text-shaped block in a result's `content`, in order. */
function toolResultTextBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap((block) =>
    block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
      ? [(block as { text: string }).text]
      : [],
  );
}

/**
 * The coded refusal a whole tool RESULT carries, wherever the tool put it.
 *
 * This is the reader the tool-execution boundary stamps from, and it is
 * deliberately the LAST place that has to know about envelope shapes: a tool
 * result reaches it before anything downstream has flattened, sanitised or
 * re-wrapped it, so a reader here sees what the tool actually wrote.
 *
 * Three places, because tools write their results three ways and the previous
 * two attempts each knew about one of them:
 *
 *   `details`      what `jsonResult` / `payloadTextResult` attach, so every
 *                  tool that returns a plain object (`tools_load`) lands here.
 *   the result     a tool that hands back the payload itself.
 *   a text block   `oc-vault-tool.results.ts` builds `content: [{type:"text",
 *                  text: JSON.stringify(payload)}]` and `isError: true` BY
 *                  HAND, with no `details` at all. `markReturnedRefusal` read
 *                  only `details`, so the Vault's `kind_use_only` was never
 *                  stamped and the save_memory nudge went on rendering on it
 *                  (`.local/next-stage/mai-probe-int8.md` FAIL 3, and again in
 *                  the 0.3.210 shakedown's re-read 3).
 *
 * A block is read per block, not joined: `tools_load` appends a "could not
 * attach" note as a second block, and the join is no longer a JSON document.
 */
export function readToolResultRefusalCode(result: unknown): string | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  const fromDetails = readPlatformRefusalCode(record.details);
  if (fromDetails !== undefined) {
    return fromDetails;
  }
  const fromResult = readPlatformRefusalCode(record);
  if (fromResult !== undefined) {
    return fromResult;
  }
  for (const text of toolResultTextBlocks(record.content)) {
    const fromText = readPlatformRefusalCodeFromText(text);
    if (fromText !== undefined) {
      return fromText;
    }
  }
  return undefined;
}
