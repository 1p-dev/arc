import type { SessionEntry } from "../config/sessions.js";
import { normalizeProviderId } from "./model-selection.js";

export function getCliSessionId(entry: SessionEntry | undefined, provider: string): string | undefined {
  if (!entry) {
    return undefined;
  }
  const normalized = normalizeProviderId(provider);
  const fromMap = entry.cliSessionIds?.[normalized];
  if (fromMap?.trim()) {
    return fromMap.trim();
  }
  if (normalized === "claude-cli") {
    const legacy = entry.claudeCliSessionId?.trim();
    if (legacy) {
      return legacy;
    }
  }
  return undefined;
}

/**
 * Records the chat's program session for a provider. `startedHere`: this runtime started the session itself rather
 * than resuming one, so it is marked (`cliSessionMarks`); a session that was only resumed never gains the mark.
 */
export function setCliSessionId(
  entry: SessionEntry,
  provider: string,
  sessionId: string,
  opts: { startedHere?: boolean } = {},
): void {
  const normalized = normalizeProviderId(provider);
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return;
  }
  if (opts.startedHere === true) {
    entry.cliSessionMarks = { ...entry.cliSessionMarks, [normalized]: trimmed };
  }
  const existing = entry.cliSessionIds ?? {};
  entry.cliSessionIds = { ...existing };
  entry.cliSessionIds[normalized] = trimmed;
  if (normalized === "claude-cli") {
    entry.claudeCliSessionId = trimmed;
  }
}

/** Whether this chat's program session for a provider is one this runtime started itself (`setCliSessionId`). */
export function cliSessionIsMarked(
  entry: SessionEntry | undefined,
  provider: string,
  sessionId: string | undefined,
): boolean {
  const id = sessionId?.trim();
  return Boolean(id && entry?.cliSessionMarks?.[normalizeProviderId(provider)] === id);
}
