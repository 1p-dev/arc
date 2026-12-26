import { appendSystemEntryMakingTranscript } from "../../gateway/system-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  claimGatewayUnfencedWarning,
  type GatewayUnfencedStart,
  type GatewayUnfencedWarningClaim,
  releaseGatewayUnfencedWarning,
} from "./gateway-unfenced-warning.js";

const log = createSubsystemLogger("agent-harness");

/**
 * Claim the one-time warning for a chat a person opened and write it into that chat, ahead of its first turn. The claim
 * is kept only when the line was written, so a chat that could not take it leaves the warning to the next one. Never
 * costs the chat its start.
 */
export async function showGatewayUnfencedWarning(
  start: GatewayUnfencedStart & { sessionKey: string },
  append: typeof appendSystemEntryMakingTranscript = appendSystemEntryMakingTranscript,
): Promise<GatewayUnfencedWarningClaim> {
  const claim = claimGatewayUnfencedWarning(start, "chat");
  if (!claim.warnedNow) {
    return claim;
  }
  let failure: string;
  try {
    const written = await append({
      sessionKey: start.sessionKey,
      type: "system-notice",
      severity: "warn",
      text: claim.warning,
      // The chat page draws a system notice only for a source it lists (`ui/src/lib/system-entry-visibility.ts`).
      data: { source: "harness-start", event: "gateway-unfenced" },
    });
    if (written.ok) {
      return claim;
    }
    failure = written.error ?? "unknown";
  } catch (error) {
    failure = formatErrorMessage(error);
  }
  releaseGatewayUnfencedWarning(start, "chat");
  log.warn(`evt=harness_gateway_unfenced_warning_not_shown session=${start.sessionKey} error=${failure}`);
  return { warnedNow: false };
}
