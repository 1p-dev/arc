import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";
import { type KnownCredential, redactCredentialAssignments } from "../../infra/exec-output-redaction.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { hasSensitiveMarker } from "../sensitive-tool-result.js";

/**
 * Masks the secrets Player One stores out of a tool result before the model
 * reads it, so a key a command happens to print does not travel to the AI
 * provider. Best-bet protection, not a boundary: only an EXACT stored value is
 * masked (operator ruling, 2026-11-14: "i want to avoid false positives..
 * sometimes tools simply need information that you might confuse for a
 * secret"), so ids, hashes, shas, UUIDs, base64 and key-shaped strings that are
 * not stored pass through untouched. And it never traps the agent (the same
 * day: "allow a back off command from the tools to get the full text"): the
 * masked result says how to get the full text back with `tool_result_unmask`.
 *
 * A result the tool marked as handing a secret over on purpose (an `oc_vault`
 * read, or `tool_result_unmask` itself) is left alone: the agent asked for it.
 */

export const UNMASK_TOOL_NAME = "tool_result_unmask";

export type ToolResultMaskOutcome = {
  result: AgentToolResult<unknown>;
  /** The stored secrets' names, never their values; empty when nothing was masked. */
  maskedNames: string[];
  /** Whether the text the model reads was masked, so a full copy is worth holding for an unmask. */
  hinted: boolean;
};

const DETAIL_DEPTH = 6;

/**
 * Every string under `value` with the stored values masked, the same object
 * when nothing changed. `details` is not sent to the model, but it is what the
 * transcript and the UI's tool card keep (exec puts its whole output there),
 * so it is masked too, without a hint.
 */
function maskDeep(value: unknown, mask: (text: string) => string, depth: number): unknown {
  if (typeof value === "string") {
    return mask(value);
  }
  if (depth > DETAIL_DEPTH || !value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const masked = maskDeep(item, mask, depth + 1);
      changed ||= masked !== item;
      return masked;
    });
    return changed ? next : value;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  let next: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const masked = maskDeep(item, mask, depth + 1);
    if (masked !== item) {
      next ??= { ...(value as Record<string, unknown>) };
      next[key] = masked;
    }
  }
  return next ?? value;
}

/**
 * A turn's results are masked only when that turn can undo it: `tools_load`
 * dispatchable and `tool_result_unmask` reachable through it, neither denied
 * by the turn's filter. Masking must never trap an agent.
 */
export function turnCanUnmask(params: {
  allowed: ReadonlySet<string>;
  loadable: ReadonlySet<string>;
  deny?: readonly string[];
}): boolean {
  const denied = new Set(params.deny ?? []);
  if (denied.has(TOOLS_LOAD_NAME) || denied.has(UNMASK_TOOL_NAME) || !params.allowed.has(TOOLS_LOAD_NAME)) {
    return false;
  }
  return params.allowed.has(UNMASK_TOOL_NAME) || params.loadable.has(UNMASK_TOOL_NAME);
}

/** The one line a masked result carries: what `[masked]` is, and the one call that undoes it. */
export function unmaskHint(names: readonly string[], toolCallId: string): string {
  const call = JSON.stringify({ tools: [UNMASK_TOOL_NAME], call: { toolCallId, reason: "<why you need it>" } });
  return (
    `${MASKED_VALUE} stands for a stored secret (${names.join(", ")}) taken out of this result. ` +
    `If you need the full text, call ${TOOLS_LOAD_NAME}(${call}).`
  );
}

/** A result with the values of labelled keys and passwords hidden, for a turn whose results get no exact check. */
export function hideLabelledValues(result: AgentToolResult<unknown>): AgentToolResult<unknown> {
  const hide = (text: string) => redactCredentialAssignments(text, { flush: true }).text;
  const content = result.content.map((block) => (block.type === "text" ? { ...block, text: hide(block.text) } : block));
  return { ...result, content, details: maskDeep(result.details, hide, 0) };
}

export function maskToolResult(
  result: AgentToolResult<unknown>,
  secrets: readonly KnownCredential[],
  toolCallId: string,
): ToolResultMaskOutcome {
  const unchanged = { result, maskedNames: [], hinted: false };
  if (secrets.length === 0 || !Array.isArray(result.content) || hasSensitiveMarker(result)) {
    return unchanged;
  }
  const values = secrets.map((secret) => secret.value);
  const nameOf = new Map(secrets.map((secret) => [secret.value, secret.name]));
  const maskInto = (names: Set<string>) => (text: string) => {
    const scrubbed = scrubExactValues(text, values, MASKED_VALUE);
    if (scrubbed.matches === 0) {
      return text;
    }
    for (const value of scrubbed.found) {
      names.add(nameOf.get(value) ?? "a stored secret");
    }
    return scrubbed.text;
  };
  const contentNames = new Set<string>();
  const maskContent = maskInto(contentNames);
  const content = result.content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    const text = maskContent(block.text);
    return text === block.text ? block : { ...block, text };
  });
  const detailNames = new Set<string>();
  const details = maskDeep(result.details, maskInto(detailNames), 0);
  if (contentNames.size === 0 && detailNames.size === 0) {
    return unchanged;
  }
  const hinted = contentNames.size > 0;
  return {
    result: {
      ...result,
      content: hinted ? [...content, { type: "text", text: unmaskHint([...contentNames], toolCallId) }] : content,
      details,
    },
    maskedNames: [...new Set([...contentNames, ...detailNames])],
    hinted,
  };
}
