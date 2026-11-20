import { emitArcChanged } from "../arc-live/events.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { redactSensitiveText } from "../logging/redact.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

/**
 * A session's own line about what it is doing now (arc), shown in the tree
 * beside the description its creator wrote. Only the session writes its own:
 * the key comes from the run, never from the model.
 */

/** One line in a tree, not a report. */
export const MAX_STATUS_LINE_CHARS = 200;

export type ParsedStatusLine = { ok: true; statusLine: string | undefined } | { ok: false; error: string };

/**
 * Checked once, where the model's words come in: one line with its whitespace
 * collapsed, bounded, and anything secret-shaped masked, because the line
 * crosses into every session above that reads the tree (as a teammate message
 * does, `redactTeamChatMessage`). An empty line clears it.
 */
export function parseStatusLine(raw: unknown): ParsedStatusLine {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: "action=status takes message: the one line to show, or an empty string to clear it.",
    };
  }
  const line = raw.replace(/\s+/g, " ").trim();
  if (!line) {
    return { ok: true, statusLine: undefined };
  }
  if (line.length > MAX_STATUS_LINE_CHARS) {
    return {
      ok: false,
      error: `A status line is at most ${MAX_STATUS_LINE_CHARS} characters (this one has ${line.length}). Say what you are doing now in one short line.`,
    };
  }
  return { ok: true, statusLine: redactSensitiveText(line) };
}

/** Set or clear a session's own status line. False when the store holds no row for it. */
export async function writeSessionStatusLine(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  statusLine: string | undefined;
}): Promise<boolean> {
  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: parseAgentSessionKey(params.sessionKey)?.agentId,
  });
  const written = await SessionStore.mutate(storePath, params.sessionKey, (existing) => {
    if (!existing) {
      return undefined;
    }
    const { statusLine: _previous, ...rest } = existing;
    return params.statusLine ? { ...rest, statusLine: params.statusLine } : rest;
  });
  if (written !== null) {
    // A page showing the arc live redraws the line (`arc-live/events.ts`).
    emitArcChanged({ what: "session", sessionKey: params.sessionKey, reason: "status-line" });
  }
  return written !== null;
}
