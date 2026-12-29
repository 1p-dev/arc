/**
 * Plain-language wording for held composer queue delivery issues, shared
 * between the chat queue strip and the Inbox Updates row.
 */

export function describeAttachmentDeliveryIssue(issue: string): string {
  const trimmed = issue.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes("not valid audio") || lower.includes("malformed")) {
    return "the audio file couldn’t be read";
  }
  if (lower.includes("exceeds") && lower.includes("ms")) {
    return "the audio file is longer than the limit";
  }
  if (lower.includes("transcrib")) {
    return "the voice note couldn’t be transcribed";
  }
  if (lower.includes("regular file") || lower.includes("could not be resolved")) {
    return "the attached file is no longer available";
  }
  return trimmed;
}

function isContextOverflowIssue(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return (
    lower.includes("context overflow") ||
    lower.includes("prompt too large") ||
    lower.includes("prompt is too long") ||
    lower.includes("context window")
  );
}

/** True when retrying immediately on the unchanged chat would fail again. */
export function isRetryUnhelpfulDeliveryIssue(issue: string): boolean {
  const trimmed = issue.trim();
  const lower = trimmed.toLowerCase();
  return (
    isContextOverflowIssue(trimmed) ||
    lower.includes("target chat no longer exists") ||
    lower.includes("malformed")
  );
}

/** True when opening the underlying chat lets the person fix the failure (compact / pick a larger model). */
export function canFixDeliveryIssueInChat(issue: string): boolean {
  return isContextOverflowIssue(issue.trim());
}

/** `attachmentAtFault` is the runtime's mark that the file is the problem. Only then can another file help. */
export function formatQueueDeliveryIssue(
  issue: string,
  attachmentAtFault: boolean,
  editable = false,
  canOpenChat = false,
): string {
  const trimmed = issue.trim();
  if (!attachmentAtFault) {
    if (isContextOverflowIssue(trimmed)) {
      return canOpenChat
        ? "This chat has grown too long for its model. Open the chat to compact it or pick a larger model."
        : "This chat has grown too long for its model. Compact it or pick a larger model.";
    }
    if (trimmed.toLowerCase().includes("target chat no longer exists")) {
      return "This chat no longer exists.";
    }
    return trimmed;
  }
  const reason = describeAttachmentDeliveryIssue(trimmed);
  if (editable) {
    const lead = reason.charAt(0).toUpperCase() + reason.slice(1).replace(/\.$/, "");
    return `${lead}. Edit your reply to send it again, with or without another file.`;
  }
  return `Couldn’t send this attachment: ${reason}. Discard it to send again with another file.`;
}

export function formatInboxHeldPreview(issue: string, hasAttachments: boolean): string {
  const trimmed = issue.trim();
  if (!trimmed) return "Couldn’t send";
  if (!hasAttachments && isContextOverflowIssue(trimmed)) {
    return "Couldn’t send: this chat has grown too long for its model";
  }
  const reason = hasAttachments ? describeAttachmentDeliveryIssue(trimmed) : trimmed;
  return `Couldn’t send: ${reason}`;
}
