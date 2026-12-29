import type { NotificationLevel } from "../../notifications/index.js";

export type OperatorNotifyOutcomeInput = {
  notifiedChannels: readonly string[];
  failedChannels: ReadonlyArray<{ channel: string; error: string }>;
  recordedInInbox?: boolean;
  activeModeName?: string;
  modeQuietForLevel?: boolean;
};

export type OperatorNotifyOutcome = {
  notified: boolean;
  inInbox?: true;
  channels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  mode?: string;
  note?: string;
};

/**
 * Format the caller-facing result of a one-way operator notification.
 *
 * A notice recorded in the operator's Inbox succeeded even when the active
 * notification mode (such as Sleep, Work, Home, or Travelling) routes that
 * urgency to no alert channels, so `notified` stays true and `note` explains
 * why no channel was pinged instead of reading like a failure.
 */
export function formatOperatorNotifyOutcome(
  result: OperatorNotifyOutcomeInput,
  urgency: NotificationLevel,
): OperatorNotifyOutcome {
  const channels = [...result.notifiedChannels];
  const failedChannels = result.failedChannels.map((entry) => ({ ...entry }));
  const inInbox = result.recordedInInbox === true;
  const mode = result.activeModeName?.trim() || undefined;
  const notified = inInbox || channels.length > 0;

  let note: string | undefined;
  if (inInbox && channels.length === 0) {
    if (result.modeQuietForLevel) {
      note = mode
        ? `Recorded in the operator's Inbox. No channel was pinged because the operator's active mode (${mode}) does not send alerts for ${urgency} notices. Do not resend.`
        : `Recorded in the operator's Inbox. No channel was pinged because the active notification mode does not send alerts for ${urgency} notices. Do not resend.`;
    } else if (failedChannels.length > 0) {
      note =
        "Recorded in the operator's Inbox, though outbound alert channel delivery failed. Do not resend to the Inbox.";
    } else {
      note = mode
        ? `Recorded in the operator's Inbox. No alert channel in the operator's active mode (${mode}) was available to ping right now. Do not resend.`
        : "Recorded in the operator's Inbox. No alert channel was available to ping right now. Do not resend.";
    }
  }

  return {
    notified,
    ...(inInbox ? { inInbox: true as const } : {}),
    channels,
    failedChannels,
    ...(mode && channels.length === 0 ? { mode } : {}),
    ...(note ? { note } : {}),
  };
}
