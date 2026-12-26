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

/** `attachmentAtFault` is the runtime's mark that the file is the problem. Only then can another file help. */
export function formatQueueDeliveryIssue(issue: string, attachmentAtFault: boolean): string {
  const trimmed = issue.trim();
  if (!attachmentAtFault) return trimmed;
  const reason = describeAttachmentDeliveryIssue(trimmed);
  return `Couldn’t send this attachment: ${reason}. Discard it to send again with another file.`;
}

export function formatInboxHeldPreview(issue: string, hasAttachments: boolean): string {
  const trimmed = issue.trim();
  if (!trimmed) return "Couldn’t send";
  const reason = hasAttachments ? describeAttachmentDeliveryIssue(trimmed) : trimmed;
  return `Couldn’t send: ${reason}`;
}
