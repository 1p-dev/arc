/**
 * Who hears that Arc refused a harness's approval prompt: the harness's lead, once per call (A-1125-27, Ops, 25 Nov
 * 2026: a harness that meets a refusal with nobody at its session can halt for good, and its lead heard nothing).
 *
 * Arc answers every prompt at once by policy (`agents/harness-permissions/approvals.ts`): nobody is asked and nothing
 * waits, so a refusal is the only outcome a lead can miss. The harness itself reads it in its adapter's words (Claude
 * Code: "User refused permission to run tool"), which an ACP answer cannot change.
 */

import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { SessionEntry } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { cleanTagLabel } from "../sessions/session-label.js";
import type { RefusedPermission } from "./harness-client/connection.js";
import { harnessNoticeStamp } from "./harness-notice-stamp.js";

const log = createSubsystemLogger("acp");

const KNOWN_TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

const REASONS: Record<RefusedPermission["reason"], string> = {
  "read-only": "the session is read-only and the call would change something",
  "outside-folder": "the call would leave the folder the session is held to",
  "no-allow-option": "the prompt offered no option that allows the one call",
};

/** Pure. What the lead reads, using runtime wording only (no harness-supplied tool title or free text). */
export function refusedPermissionText(params: {
  name: string;
  sessionKey?: string;
  refusal: RefusedPermission;
}): string {
  const { name, sessionKey, refusal } = params;
  const kind = refusal.kind && KNOWN_TOOL_KINDS.has(refusal.kind) ? refusal.kind : undefined;
  const call = kind ? `${/^[aeiou]/i.test(kind) ? "an" : "a"} ${kind} tool call` : "a tool call";
  const where = sessionKey?.trim() ? ` Check its chat (${sessionKey.trim()}) for the tool call.` : "";
  return (
    `${name} asked for permission to run ${call}, and Arc refused it: ${REASONS[refusal.reason]}. ` +
    `Arc's policy answered; nobody was asked. ${name} read it as the user refusing, and may have stopped to wait.${where}`
  );
}

/** Pure. The lead to tell: the session that started the harness, never the harness itself. */
export function refusedPermissionLead(sessionKey: string, entry: SessionEntry | undefined): string | undefined {
  const lead = typeof entry?.spawnedBy === "string" ? entry.spawnedBy.trim() : "";
  return lead && lead.toLowerCase() !== sessionKey.trim().toLowerCase() ? lead : undefined;
}

export async function tellLeadOfRefusedPermission(
  params: { sessionKey: string; entry: SessionEntry | undefined; refusal: RefusedPermission },
  deps: { deliver?: typeof deliverSystemSessionInput } = {},
): Promise<boolean> {
  const lead = refusedPermissionLead(params.sessionKey, params.entry);
  if (!lead) {
    return false;
  }
  const name = cleanTagLabel(params.entry?.label) || params.sessionKey;
  const call = params.refusal.toolCallId ?? `${params.refusal.kind ?? "call"}:${Date.now()}`;
  const stamp = harnessNoticeStamp({ childSessionKey: params.sessionKey, targetSessionKey: lead });
  try {
    await (deps.deliver ?? deliverSystemSessionInput)({
      sessionKey: lead,
      idempotencyKey: `harness-permission-refused:${params.sessionKey}:${call}`,
      input: {
        kind: "system",
        type: "acp-progress",
        ...stamp,
        text: refusedPermissionText({ name, sessionKey: params.sessionKey, refusal: params.refusal }),
        data: { event: "error", childSessionKey: params.sessionKey },
      },
    });
    return true;
  } catch (error) {
    log.warn(
      `evt=harness-permission-refused-notice-failed session=${params.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return false;
  }
}
