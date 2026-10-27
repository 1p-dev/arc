/**
 * The words of a share notice for the person, from the notice's data
 * (operator, 2026-10-27): a sentence in parts, plain words and names another
 * instance chose, which `ShareNoticeLine` draws. Null for an event this
 * browser does not know, which then shows the runtime's text.
 */

import { asRow, readString } from "./wire-read";

export type ShareNoticePart = string | { peer: string; strong?: boolean };

const ACTORS: Record<string, string> = {
  operator: "You",
  agent: "Your agent",
  owner: "The owner",
  member: "A member",
};

/** "a, b and c". */
function listOf(items: readonly string[]): ShareNoticePart[] {
  const parts: ShareNoticePart[] = [];
  items.forEach((item, index) => {
    if (index > 0) parts.push(index === items.length - 1 ? " and " : ", ");
    parts.push({ peer: item });
  });
  return parts;
}

/** The sentence's parts, or null for an event this browser does not know. */
export function shareNoticeParts(data: Record<string, unknown> | undefined): ShareNoticeShareNoticePart[] | null {
  if (!data || data.source !== "share-notice") return null;
  const event = readString(data.event);
  const name = readString(data.shareName).trim();
  const share: ShareNoticePart[] = name ? [{ peer: name, strong: true }] : ["a share"];
  const by = readString(data.by);
  const actor = ACTORS[by];
  const member = asRow(data.member);
  const who: ShareNoticePart[] = member
    ? [{ peer: readString(member.displayName) || "Someone" }, " (", { peer: readString(member.installation) }, ")"]
    : ["A member"];
  const files = (Array.isArray(data.documents) ? data.documents : [])
    .map((doc) => readString(asRow(doc)?.filename))
    .filter(Boolean);
  const docs: ShareNoticePart[] = files.length ? listOf(files) : ["a file"];
  const reason = readString(data.reason).trim();
  const then = (parts: ShareNoticePart[]): ShareNoticePart[] => (reason ? [...parts, " ", reason.charAt(0).toUpperCase() + reason.slice(1), "."] : parts);
  const lead = (fallback: string): string => actor ?? fallback;

  switch (event) {
    case "share-created":
      return [lead("This chat"), " shared ", ...docs, " as ", ...share, "."];
    case "asked":
      return ["You asked to join ", ...share, ". Waiting for the owner to answer."];
    case "joined":
      return ["You joined ", ...share, "."];
    case "refused":
      return ["The owner turned down your request to join ", ...share, "."];
    case "member-approved":
      return then([lead("Someone"), " approved ", ...who, " to join ", ...share, "."]);
    case "member-joined":
      return [...who, " joined ", ...share, "."];
    case "member-left":
      return [...who, " left ", ...share, "."];
    case "member-removed":
      return actor ? [actor, " removed ", ...who, " from ", ...share, "."] : [...who, " was removed from ", ...share, "."];
    case "removed":
      return ["The owner removed you from ", ...share, "."];
    case "left":
      return [by === "agent" ? "Your agent" : "You", " left ", ...share, "."];
    case "link-rotated":
      return [lead("Someone"), " made a new link for ", ...share, ". The old link no longer works."];
    case "requests-expired":
      return ["Requests to join ", ...share, " expired before anyone answered them."];
    case "document-on":
      return [lead("Someone"), " started sharing ", ...docs, " again in ", ...share, "."];
    case "document-off":
      return [lead("Someone"), " stopped sharing ", ...docs, " in ", ...share, "."];
    case "document-added":
      return [lead("Someone"), " added ", ...docs, " to ", ...share, "."];
    case "document-dropped":
      return [lead("Someone"), " took ", ...docs, " out of ", ...share, "."];
    case "share-ended":
      return actor ? [actor, " ended ", ...share, "."] : [...share, " ended."];
    case "share-expired":
      return [...share, " expired."];
    case "share-paused":
      return [...share, " is paused while this chat is in Trash."];
    case "always-on":
      return ["Messages and files from ", ...who, " now wake this chat."];
    case "always-off":
      return ["Messages and files from ", ...who, " no longer wake this chat."];
    case "wake-limit":
      return then([lead("Someone"), " changed how many turns members can start in this chat each day."]);
    default:
      return null;
  }
}
