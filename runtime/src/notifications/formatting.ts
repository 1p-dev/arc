/**
 * Shared notification text formatting and generic target-address extraction
 * helpers (D11, #674 P3-4, N-07).
 *
 * Single source of truth consumed by both `messaging-adapter.ts` and
 * `channels/operator/registry.ts` so the registered messaging path and legacy
 * helpers never drift apart.
 */

import type { NotificationTarget } from "./contract.js";

/** Turn escaped `\r\n`, `\n`, and `\t` sequences into their literal characters. */
export function normalizeNotificationEscapes(text: string): string {
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t");
}

/** Strip common markdown decorations while keeping prose intact. */
export function stripNotificationMarkdown(text: string): string {
  return text
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?=$|[^*\w])/g, "$1$2")
    .replace(/(^|[^_\w])_([^_\n]+)_(?=$|[^_\w])/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");
}

/** Collapse runs of 3+ newlines and trailing horizontal whitespace on lines. */
export function tightenNotificationWhitespace(text: string): string {
  return text
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trimEnd();
}

/** Format notification text for a channel given whether it renders markdown natively. */
export function formatNotificationText(text: string, supportsMarkdown: boolean): string {
  const normalized = normalizeNotificationEscapes(text);
  const rendered = supportsMarkdown ? normalized : stripNotificationMarkdown(normalized);
  return tightenNotificationWhitespace(rendered);
}

/** Generic fallback address extraction from a configured target object. */
export function defaultNotificationTargetAddress(target: NotificationTarget): string | undefined {
  const value =
    target.chat_id ??
    target.user_id ??
    target.address ??
    target.jid ??
    target.phone ??
    target.to ??
    Object.entries(target).find(
      ([key, entry]) => key !== "label" && key !== "account" && key !== "accountId" && typeof entry === "string",
    )?.[1];
  const trimmed = value?.trim();
  return trimmed || undefined;
}
