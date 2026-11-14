import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import type { KnownCredential } from "../../infra/exec-output-redaction.js";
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
};

/** The one line a masked result carries: what `[masked]` is, and the one call that undoes it. */
export function unmaskHint(names: readonly string[], toolCallId: string): string {
  const call = JSON.stringify({ tools: [UNMASK_TOOL_NAME], call: { toolCallId, reason: "<why you need it>" } });
  return (
    `${MASKED_VALUE} stands for a stored secret (${names.join(", ")}) taken out of this result. ` +
    `If you need the full text, call tools_load(${call}).`
  );
}

export function maskToolResult(
  result: AgentToolResult<unknown>,
  secrets: readonly KnownCredential[],
  toolCallId: string,
): ToolResultMaskOutcome {
  if (secrets.length === 0 || !Array.isArray(result.content) || hasSensitiveMarker(result)) {
    return { result, maskedNames: [] };
  }
  const values = secrets.map((secret) => secret.value);
  const nameOf = new Map(secrets.map((secret) => [secret.value, secret.name]));
  const names = new Set<string>();
  const content = result.content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    const scrubbed = scrubExactValues(block.text, values, MASKED_VALUE);
    if (scrubbed.matches === 0) {
      return block;
    }
    for (const value of scrubbed.found) {
      names.add(nameOf.get(value) ?? "a stored secret");
    }
    return { ...block, text: scrubbed.text };
  });
  if (names.size === 0) {
    return { result, maskedNames: [] };
  }
  const maskedNames = [...names];
  return {
    result: { ...result, content: [...content, { type: "text", text: unmaskHint(maskedNames, toolCallId) }] },
    maskedNames,
  };
}
