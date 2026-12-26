import { CONFIRM_TOKEN_PREFIX, CONFIRM_TOKEN_TTL_MS, type ConfirmRefusal } from "./tokens.js";

/**
 * A tool call's part in the confirm step (A-1126-37), and the words of the step, for every tool that confirms a call
 * this way: the workspace tools' cross-project reach and the harness settings (A-1127-07). One shape and one set of
 * sentences, so an agent meets the same step wherever it is asked to confirm. (exec's held commands answer with
 * their own facts as JSON, `exec-confirm/result.ts`, and are bound by the same tokens.)
 *
 * The tool's schema takes only `confirm` and `reason`, in a few words each: the step is never described on the tool
 * surface (Frank, 26 Nov 2026 20:14). The `confirm_required` answer carries everything: what is unusual, the token,
 * and the exact way to send the call again.
 */

/** One tool call, for its confirm: the tool, its own arguments as text, and what the agent sent to confirm it. */
export type ToolCallConfirm = {
  tool: string;
  /** The call's arguments as canonical text, the confirm fields left out (`callTextOf`). */
  call: string;
  presented?: { token: string; reason: string | undefined };
  /** Shared by every check in this one call: once confirmed, the call's later checks go ahead too. */
  state: { confirmed: boolean };
};

/** The confirm part of one call of `tool` with `params`. Only a value that is a confirm token counts as one. */
export function toolCallConfirmOf(tool: string, params: Record<string, unknown>): ToolCallConfirm {
  // `workspace_delete_file`'s own `confirm` repeats a path: only a token is a token.
  const sent = typeof params.confirm === "string" ? params.confirm.trim() : "";
  const presentedToken = sent.startsWith(CONFIRM_TOKEN_PREFIX) ? sent : undefined; // secret-scan-ok: a one-time confirm token, not a secret
  return {
    tool,
    call: callTextOf(params),
    state: { confirmed: false },
    ...(presentedToken ? { presented: presentedOf(presentedToken, params.reason) } : {}),
  };
}

/** What the agent sent to confirm: the token, and its reason as given (cleaned where it is read). */
function presentedOf(sent: string, reason: unknown): { token: string; reason: string | undefined } {
  return { token: sent, reason: typeof reason === "string" ? reason : undefined }; // secret-scan-ok: a one-time confirm token, not a secret
}

/** The call's arguments as canonical text: keys sorted at every depth, the confirm fields left out. */
export function callTextOf(params: Record<string, unknown>): string {
  const { confirm: _confirm, reason: _reason, ...rest } = params;
  return JSON.stringify(sortKeys(rest));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .toSorted()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

const REFUSED_BECAUSE: Record<Exclude<ConfirmRefusal["refusal"], "facts-changed">, string> = {
  "unknown-or-used": "that token was already used, or is not one this gateway issued",
  expired: "that token had expired",
  "other-run": "that token was issued to another chat or another run",
  "other-part": "that token was issued for a different call",
  "other-kind": "that token was issued for something else",
};

/** Why a token that was sent was not taken, in words. `factsChanged` says what changed when the facts did. */
export function confirmRefusalWords(refused: ConfirmRefusal, factsChanged: string): string {
  return refused.refusal === "facts-changed" ? factsChanged : REFUSED_BECAUSE[refused.refusal];
}

/**
 * The `confirm_required` sentence: what is unusual (`facts`), why a token sent was not taken, and the exact way to
 * send the call again. `factsChanged` says what changed for a token refused because the facts did.
 */
export function confirmRequiredMessage(params: {
  facts: string;
  tool: string;
  token: string;
  /** What the agent means to do, after "If you mean to": "reach it", "make this change". */
  intent: string;
  factsChanged: string;
  refused?: ConfirmRefusal;
}): string {
  const because = params.refused ? confirmRefusalWords(params.refused, params.factsChanged) : undefined;
  const why = because ? ` The token sent was not taken: ${because}.` : "";
  return (
    `confirm_required: ${params.facts}.${why} If you mean to ${params.intent}, send the same ${params.tool} call again ` +
    `with confirm: "${params.token}" and reason: one line on why. The token works once, for this exact call, for the ` +
    `next ${Math.round(CONFIRM_TOKEN_TTL_MS / 60_000)} minutes.`
  );
}

/** The `confirm_reason_required` sentence: a token sent with no reason is asked for again, and is not spent. */
export function confirmReasonRequiredMessage(params: { tool: string; why: string }): string {
  return (
    `confirm_reason_required: a confirm needs a reason. Send the same ${params.tool} call again with the same confirm ` +
    `token and reason: one line on why ${params.why}.`
  );
}
