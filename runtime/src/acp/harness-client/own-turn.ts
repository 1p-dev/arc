/**
 * A turn a harness starts on its own, with no prompt of Arc's: a background task of its own ending, a message from
 * another of its sessions (Claude Code's own messaging), a timer or loop of its own. Arc must never have a turn it
 * does not show, so whatever the session says between Arc's prompts that makes a turn (text, thinking, a step) is
 * handed to a recorder, which writes it in the chat as a prompted turn is written (`gateway/harness-own-turn.ts`).
 *
 * It ends at the update the harness's definition names as a turn's end (`acp.ownTurns`, Claude Code's result usage,
 * which says what started it), when a prompt of Arc's takes the session, when the session closes, or after a quiet
 * spell with nothing heard, for a harness that names no end. A status alone (a title, a mode, the commands) starts
 * none. What the session replays as it opens again is its history, not a turn, and is never handed on.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { harnessUpdateEvent } from "./events.js";

const log = createSubsystemLogger("harness-client");

/** How long an own turn may say nothing before it is taken as ended, for a harness whose end is not known. */
export const HARNESS_OWN_TURN_QUIET_MS = 60_000;
/**
 * The most updates one own turn takes before it is written and a new one begins: a turn is buffered until it ends, and
 * a harness that never goes quiet would otherwise never be written (security review of lane J, L3).
 */
export const HARNESS_OWN_TURN_MAX_EVENTS = 2_000;
/** The most text (thinking, text, steps' input and output) one own turn buffers before it is written, as above. */
export const HARNESS_OWN_TURN_MAX_CHARS = 2_000_000;
/** How many silent peer messages (a turn that said nothing) one session records a minute; any more are not written. */
export const HARNESS_SILENT_PEER_ROWS_PER_MINUTE = 6;

/** What started an own turn, as the harness said it (Claude Code's result `origin`); every field is its claim. */
export type HarnessOwnTurnCause = {
  kind: string;
  /** A peer session's address and display name, and the message it sent, for a message from one. */
  from?: string;
  name?: string;
  body?: string;
  /** The connecting process the harness verified for a peer's message, on this machine. */
  verifiedPeerPid?: number;
  /** The Arc session that process belongs to, when it is one of this gateway's harness sessions. */
  fromSessionKey?: string;
  /** For a task's notification: what kind (a schedule's fire, a peer's send ...). */
  subkind?: string;
};

export type HarnessOwnTurnEnd = {
  /**
   * `result`: the harness said it ended; `prompt`: Arc's prompt took the session; `closed`; `quiet`; `limit`: it ran to
   * `HARNESS_OWN_TURN_MAX_EVENTS`, and what follows is a new own turn.
   */
  reason: "result" | "prompt" | "closed" | "quiet" | "limit";
  cause?: HarnessOwnTurnCause;
};

/** Where an own turn's events go, from its first to its end. */
export type HarnessOwnTurnSink = {
  event(event: AcpRuntimeEvent): void;
  end(end: HarnessOwnTurnEnd): void;
};

/** Opens the record of an own turn for a session, or undefined when nothing records it (a test, a gateway without one). */
export type HarnessOwnTurnRecorder = (params: {
  sessionKey: string;
  harness: string;
}) => HarnessOwnTurnSink | undefined;

type Fields = Record<string, unknown>;

/** About how much text an update adds to a buffered turn. */
function eventChars(event: AcpRuntimeEvent): number {
  if (event.type === "text_delta") {
    return event.text.length;
  }
  if (event.type === "tool_call") {
    return event.text.length + (event.input?.length ?? 0) + (event.output?.length ?? 0);
  }
  return 0;
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** The cause an update carries under `key` in its `_meta`, read leniently and bounded. */
export function readHarnessOwnTurnCause(update: Fields, key: string | undefined): HarnessOwnTurnCause | undefined {
  const raw = key && isFields(update._meta) ? update._meta[key] : undefined;
  if (!isFields(raw)) {
    return undefined;
  }
  const kind = optionalText(raw.kind, 64);
  if (!kind) {
    return undefined;
  }
  const from = optionalText(raw.from, 200);
  const name = optionalText(raw.name, 64);
  const body = optionalText(raw.body, 8_000);
  const subkind = optionalText(raw.subkind, 64);
  const pid = raw.verifiedPeerPid;
  return {
    kind,
    ...(from ? { from } : {}),
    ...(name ? { name } : {}),
    ...(body ? { body } : {}),
    ...(subkind ? { subkind } : {}),
    ...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? { verifiedPeerPid: pid } : {}),
  };
}

/** Whether the update is the end the definition names for an own turn. */
function endsOwnTurn(update: Fields, ends: HarnessDefinition["acp"]["ownTurns"]): boolean {
  return ends?.endsOn === "usage-with-cost" && update.sessionUpdate === "usage_update" && isFields(update.cost);
}

/** Whether the event is the harness working (text, thinking, a step), which starts a turn; a status does not. */
function makesTurn(event: AcpRuntimeEvent): boolean {
  return event.type === "text_delta" || event.type === "tool_call";
}

export class HarnessOwnTurns {
  private open: HarnessOwnTurnSink | undefined;
  /** When the open turn began: a peer's process that started after then did not send what started it. */
  private openedAt: number | undefined;
  private openEvents = 0;
  private openChars = 0;
  /** When this session last recorded silent peer messages, for their rate (`HARNESS_SILENT_PEER_ROWS_PER_MINUTE`). */
  private silentPeerRows: number[] = [];
  private quiet: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly params: {
      sessionKey: string;
      definition: HarnessDefinition;
      record?: HarnessOwnTurnRecorder;
      quietMs?: number;
      /**
       * Which of this gateway's harness sessions a process on this machine belongs to, started by `startedBy`
       * (`session-processes.ts`).
       */
      sessionOfProcess?: (pid: number, startedBy?: number) => string | undefined;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.params.now ?? Date.now)();
  }

  /** Whether an own turn is being recorded now. */
  get running(): boolean {
    return this.open !== undefined;
  }

  /** An update the session heard while no prompt of Arc's held it, and it was not opening. */
  heard(update: unknown): void {
    if (!isFields(update) || !this.params.record) {
      return;
    }
    const { definition } = this.params;
    if (endsOwnTurn(update, definition.acp.ownTurns)) {
      const cause = this.withSender(readHarnessOwnTurnCause(update, definition.acp.ownTurns?.originMeta));
      // A turn that said nothing still had a cause worth showing: a message that reached it, answered in silence.
      // Any local process can send those, so only a few a minute are written.
      if (!this.open && cause && cause.kind !== "human" && this.takeSilentPeerRow()) {
        this.open = this.params.record({ sessionKey: this.params.sessionKey, harness: definition.id });
      }
      this.finish({ reason: "result", ...(cause ? { cause } : {}) });
      return;
    }
    const event = harnessUpdateEvent(update, definition.acp);
    if (!event) {
      return;
    }
    if (!this.open) {
      if (!makesTurn(event)) {
        return;
      }
      this.open = this.params.record({ sessionKey: this.params.sessionKey, harness: definition.id });
      if (!this.open) {
        return;
      }
      this.openedAt = this.now();
      log.info(`evt=harness-own-turn-started session=${this.params.sessionKey} harness=${definition.id}`);
    }
    this.open.event(event);
    this.openEvents += 1;
    this.openChars += eventChars(event);
    if (this.openEvents >= HARNESS_OWN_TURN_MAX_EVENTS || this.openChars >= HARNESS_OWN_TURN_MAX_CHARS) {
      this.finish({ reason: "limit" });
      return;
    }
    this.armQuiet();
  }

  /** Whether a silent peer message may be recorded now, under the session's rate; counts it when it may. */
  private takeSilentPeerRow(): boolean {
    const now = this.now();
    this.silentPeerRows = this.silentPeerRows.filter((at) => now - at < 60_000);
    if (this.silentPeerRows.length >= HARNESS_SILENT_PEER_ROWS_PER_MINUTE) {
      log.warn(`evt=harness-own-turn-silent-peer-dropped session=${this.params.sessionKey}`);
      return false;
    }
    this.silentPeerRows.push(now);
    return true;
  }

  /** A prompt of Arc's takes the session, or the session closes: an own turn still open ends here. */
  end(reason: "prompt" | "closed"): void {
    if (this.open) {
      this.finish({ reason });
    }
  }

  /** A peer's cause, with the Arc session its verified process belongs to, never the one it names itself. */
  private withSender(cause: HarnessOwnTurnCause | undefined): HarnessOwnTurnCause | undefined {
    if (!cause?.verifiedPeerPid || !this.params.sessionOfProcess) {
      return cause;
    }
    const fromSessionKey = this.params.sessionOfProcess(cause.verifiedPeerPid, this.openedAt ?? this.now());
    return fromSessionKey && fromSessionKey !== this.params.sessionKey ? { ...cause, fromSessionKey } : cause;
  }

  private armQuiet(): void {
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.finish({ reason: "quiet" }), this.params.quietMs ?? HARNESS_OWN_TURN_QUIET_MS);
    this.quiet.unref?.();
  }

  private finish(end: HarnessOwnTurnEnd): void {
    clearTimeout(this.quiet);
    this.quiet = undefined;
    const open = this.open;
    this.open = undefined;
    this.openedAt = undefined;
    this.openEvents = 0;
    this.openChars = 0;
    if (!open) {
      return;
    }
    log.info(
      `evt=harness-own-turn-ended session=${this.params.sessionKey} harness=${this.params.definition.id} reason=${end.reason}${end.cause ? ` cause=${end.cause.kind}` : ""}`,
    );
    try {
      open.end(end);
    } catch (error) {
      log.warn(
        `evt=harness-own-turn-record-failed session=${this.params.sessionKey} error=${JSON.stringify(String(error))}`,
      );
    }
  }
}
