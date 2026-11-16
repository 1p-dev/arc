import { randomUUID } from "node:crypto";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { createSensitiveToolResultDetails } from "../sensitive-tool-result.js";
import { HOLD_MS, readUnmaskedResult } from "./held.js";
import { UNMASK_TOOL_NAME } from "./mask.js";
import { type MaskSecretsDeps, maskableSecrets } from "./secrets.js";

/**
 * `tool_result_unmask`: the back-off from the tool-result mask (operator
 * ruling, 2026-11-14: "allow a back off command from the tools to get the full
 * text"). It hands back a masked result in full, so masking never traps an
 * agent that genuinely needs the value. No approval card: the agent already ran
 * the tool that printed the value, so a card would add a step and protect
 * nothing. What it does leave is a trace: a log line naming the secrets, the
 * tool and the reason (never a value), and a quiet "Unmasked <name> for <tool>"
 * line in the chat for the operator.
 *
 * Its own result is marked sensitive, so the adapter does not mask it again and
 * the transcript keeps a placeholder rather than the secret.
 */

const log = createSubsystemLogger("tool-result-mask");

/** The always-logged event for an unmask. */
export const TOOL_RESULT_UNMASKED_EVENT = "tool-result-unmasked";
/** The chat line's `system-notice` source, which the chat UI shows as a quiet strip. */
export const UNMASK_NOTICE_SOURCE = "tool-result-unmask";

const REASON_LIMIT = 200;

export type UnmaskEntry = {
  sessionKey: string;
  text: string;
  data: Record<string, unknown>;
  idempotencyKey: string;
};

export type UnmaskToolDeps = {
  deliver?: (entry: UnmaskEntry) => Promise<unknown>;
  now?: () => number;
  secrets?: MaskSecretsDeps;
};

async function deliverEntry(entry: UnmaskEntry): Promise<unknown> {
  const { deliverPassiveSystemEntry } = await import("./entry.runtime.js");
  return await deliverPassiveSystemEntry({ ...entry, type: "system-notice", severity: "info" });
}

function refusal(code: string, message: string) {
  return { status: "error", error: code, message };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

/** The agent's reason, as the log and the chat line keep it: one line, bounded, with no stored secret in it. */
async function cleanReason(raw: unknown, deps: UnmaskToolDeps): Promise<string> {
  const reason = text(raw).slice(0, REASON_LIMIT);
  if (!reason) {
    return reason;
  }
  try {
    const known = await maskableSecrets(deps.secrets);
    return scrubExactValues(
      reason,
      known.map((entry) => entry.value),
      MASKED_VALUE,
    ).text;
  } catch {
    return reason;
  }
}

/**
 * The chat is the one this tool was built for, never one a call names: a held
 * result is read only by the chat that held it.
 */
export function createToolResultUnmaskTool(registrationCtx?: { sessionKey?: string }, deps: UnmaskToolDeps = {}) {
  const sessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: UNMASK_TOOL_NAME,
    label: "Unmask tool result",
    description:
      "Return a tool result in full after Player One masked a stored secret in it as [masked]. Pass the toolCallId the masked result names and a short reason. Each unmask is logged and noted in the chat.",
    parameters: {
      type: "object",
      properties: {
        toolCallId: { type: "string", description: "The toolCallId the masked result names." },
        reason: { type: "string", description: "Why you need the full text, in a few words." },
      },
      required: ["toolCallId", "reason"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      if (!sessionKey) {
        return refusal("no_session_key", "No chat is known in this context, so no masked result can be found.");
      }
      const toolCallId = text(params.toolCallId);
      const reason = await cleanReason(params.reason, deps);
      if (!toolCallId || !reason) {
        return refusal("missing_argument", "Pass the masked result's toolCallId and a short reason.");
      }
      const held = readUnmaskedResult(sessionKey, toolCallId, (deps.now ?? Date.now)());
      if (!held) {
        return refusal(
          "not_found",
          `Nothing masked is held for ${toolCallId} in this chat: that result was not masked, or it was masked more than ${HOLD_MS / 60_000} minutes ago or before a restart. Run the original tool again if you still need its output.`,
        );
      }
      const names = held.names.join(", ");
      log.info(`unmasked ${names} for ${held.toolName}; reason: ${reason}`, {
        evt: TOOL_RESULT_UNMASKED_EVENT,
        tool: held.toolName,
        names: held.names.join(","),
        session: sessionKey,
      });
      void (deps.deliver ?? deliverEntry)({
        sessionKey,
        text: `Unmasked ${names} for ${held.toolName}`,
        data: { source: UNMASK_NOTICE_SOURCE, tool: held.toolName, names: held.names, reason },
        idempotencyKey: `tool-result-unmask:${randomUUID()}`,
      }).catch((error: unknown) => {
        log.warn(`unmask chat line not written: ${String(error)}`, {
          evt: "tool-result-unmask-entry-failed",
          session: sessionKey,
        });
      });
      return {
        content: held.content,
        details: createSensitiveToolResultDetails({ unmasked: true, tool: held.toolName, names: held.names }),
      };
    },
  };
}
