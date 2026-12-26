import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../../config/paths.js";
import type { ExecApprovalLimitReset, ExecApprovalTurnOn } from "../../../infra/exec-approvals.js";
import { readJsonFile, writeJsonAtomic } from "../../../infra/json-files.js";
import { isMessageOrigin, type MessageOrigin } from "../../../sessions/message-origin.js";
import { normalizeScheduledJobsCarrier, type ScheduledJobMakers } from "../../../sessions/turn-scheduled-jobs.js";
import { CARD_QUOTE_MAX_CHARS } from "./card-text.js";

/**
 * A gateway restart never drops a waiting turn-on card silently. The approval manager and the card's answer
 * callback live in memory, so a card waiting when the process stops is gone. Each waiting card is persisted in a small
 * file in the state directory (mode 0600, atomic rename, serialized per file) from before it is raised until its note
 * goes out. On boot:
 *
 * - `seedTakeOnCardsDroppedOnRestart`, awaited before the gateway serves requests: reads the file, marks each
 *   unanswered card expired in the approval manager (so a late Yes is refused as expired during a restart), and clears
 *   the file. Never throws into boot.
 * - `tellTakeOnCardsDroppedOnRestart`, run in a boot job once the gateway is up: closes each unanswered card's entry
 *   in the chat it sits in and tells the asking chat, preserving the asking turn's stamped provenance (recording with
 *   no woken turn when none was stamped). Every step is bounded and caught so it never rejects.
 */

export const TAKE_ON_CARDS_FILENAME = "take-on-cards.json";
const TAKE_ON_CARDS_STORE_VERSION = 1;

/** One waiting card as stored on disk. */
export type WaitingTakeOnCard = {
  id: string;
  /** The chat that asked, which is told. */
  sessionKey: string;
  /** The chat the card sits in: the asking chat, or the operator's lead chat for a helper. */
  cardSessionKey: string;
  /** The card's sentence. */
  line: string;
  /**
   * The card's sentence as the asking agent may read it, when that differs (a sandboxed caller is shown an account's
   * stand-in, never its owner): what the restart note quotes. `line` when left out.
   */
  agentLine?: string;
  expiresAtMs: number;
  /** The asking turn's stamped origin and scheduled jobs, carried onto the restart note. */
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
  /** The operator's yes arrived and the work started: its outcome is unknown after a restart. */
  answered?: true;
  /** The card asked to use a limit reset: its closing entry repeats these and says what came of it. */
  limitReset?: ExecApprovalLimitReset;
  /** The card asked to turn a provider or account back on: the same. */
  turnOn?: ExecApprovalTurnOn;
};

export type TakeOnCardWaitingStore = {
  keep: (card: Omit<WaitingTakeOnCard, "answered">) => Promise<void>;
  markAnswered: (id: string) => Promise<void>;
  forget: (id: string) => Promise<void>;
};

type FileOption = { file?: string };

export function resolveTakeOnCardsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), TAKE_ON_CARDS_FILENAME);
}

function fileOf(options: FileOption | undefined): string {
  return options?.file ?? resolveTakeOnCardsPath();
}

/** One write at a time per file, so concurrent cards never lose each other. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(file: string, step: () => Promise<T>): Promise<T> {
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.then(step, step);
  const settled = next.catch(() => undefined);
  queues.set(file, settled);
  void settled.then(() => {
    if (queues.get(file) === settled) {
      queues.delete(file);
    }
  });
  return next;
}

function parseCard(value: unknown): WaitingTakeOnCard | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const sessionKey = typeof raw.sessionKey === "string" ? raw.sessionKey.trim() : "";
  const cardSessionKey = typeof raw.cardSessionKey === "string" ? raw.cardSessionKey.trim() : "";
  if (
    !id ||
    !sessionKey ||
    !cardSessionKey ||
    typeof raw.line !== "string" ||
    typeof raw.expiresAtMs !== "number" ||
    !Number.isFinite(raw.expiresAtMs)
  ) {
    return null;
  }
  const jobs = normalizeScheduledJobsCarrier(raw);
  return {
    id,
    sessionKey,
    cardSessionKey,
    line: raw.line.slice(0, CARD_QUOTE_MAX_CHARS),
    ...(typeof raw.agentLine === "string" ? { agentLine: raw.agentLine.slice(0, CARD_QUOTE_MAX_CHARS) } : {}),
    expiresAtMs: raw.expiresAtMs,
    ...(isMessageOrigin(raw.origin) ? { origin: raw.origin } : {}),
    ...(jobs.scheduledJobs?.length ? { scheduledJobs: jobs.scheduledJobs } : {}),
    ...(jobs.scheduledJobs?.length && jobs.scheduledJobMakers ? { scheduledJobMakers: jobs.scheduledJobMakers } : {}),
    ...(raw.answered === true ? { answered: true as const } : {}),
    // Our own file, written from a checked card; the page reads each field on its own.
    ...(raw.limitReset && typeof raw.limitReset === "object"
      ? { limitReset: raw.limitReset as ExecApprovalLimitReset }
      : {}),
    ...(raw.turnOn && typeof raw.turnOn === "object" ? { turnOn: raw.turnOn as ExecApprovalTurnOn } : {}),
  };
}

async function readCards(file: string): Promise<WaitingTakeOnCard[]> {
  const parsed = await readJsonFile<{ version?: unknown; cards?: unknown }>(file);
  if (!parsed || parsed.version !== TAKE_ON_CARDS_STORE_VERSION || !Array.isArray(parsed.cards)) {
    return [];
  }
  const valid: WaitingTakeOnCard[] = [];
  for (const entry of parsed.cards) {
    const card = parseCard(entry);
    if (card) {
      valid.push(card);
    }
  }
  return valid;
}

async function writeCards(file: string, cards: WaitingTakeOnCard[]): Promise<void> {
  await writeJsonAtomic(
    file,
    { version: TAKE_ON_CARDS_STORE_VERSION, cards },
    { mode: 0o600, ensureDirMode: 0o700, trailingNewline: true },
  );
}

function update(file: string, change: (cards: WaitingTakeOnCard[]) => WaitingTakeOnCard[]): Promise<void> {
  return serialized(file, async () => {
    await writeCards(file, change(await readCards(file)));
  });
}

/** Persist a waiting card before it is raised. Throws if it cannot be written so the card is not raised. */
export function keepWaitingTakeOnCard(card: Omit<WaitingTakeOnCard, "answered">, options?: FileOption): Promise<void> {
  const jobs = normalizeScheduledJobsCarrier(card);
  const kept: WaitingTakeOnCard = {
    id: card.id.trim(),
    sessionKey: card.sessionKey.trim(),
    cardSessionKey: card.cardSessionKey.trim(),
    line: card.line.slice(0, CARD_QUOTE_MAX_CHARS),
    ...(typeof card.agentLine === "string" ? { agentLine: card.agentLine.slice(0, CARD_QUOTE_MAX_CHARS) } : {}),
    expiresAtMs: card.expiresAtMs,
    ...(card.limitReset ? { limitReset: card.limitReset } : {}),
    ...(card.turnOn ? { turnOn: card.turnOn } : {}),
    ...(isMessageOrigin(card.origin) ? { origin: card.origin } : {}),
    ...(jobs.scheduledJobs?.length ? { scheduledJobs: jobs.scheduledJobs } : {}),
    ...(jobs.scheduledJobs?.length && jobs.scheduledJobMakers ? { scheduledJobMakers: jobs.scheduledJobMakers } : {}),
  };
  return update(fileOf(options), (cards) => [...cards.filter((existing) => existing.id !== kept.id), kept]);
}

/** Record that the operator said yes and the approved work is about to run. */
export function markTakeOnCardAnswered(id: string, options?: FileOption): Promise<void> {
  const target = id.trim();
  return update(fileOf(options), (cards) =>
    cards.map((card) => (card.id === target ? { ...card, answered: true as const } : card)),
  );
}

/** Remove a card once its answer note has gone out: nothing is left to report after a restart. */
export function forgetWaitingTakeOnCard(id: string, options?: FileOption): Promise<void> {
  const target = id.trim();
  return update(fileOf(options), (cards) => cards.filter((card) => card.id !== target));
}

export function readWaitingTakeOnCards(options?: FileOption): Promise<WaitingTakeOnCard[]> {
  const file = fileOf(options);
  return serialized(file, () => readCards(file));
}

/**
 * Boot sweep step 1 (awaited before requests are served): reads waiting cards left by the previous process, marks each
 * unanswered card expired in the approval manager, and clears the file. Treats missing or damaged files as empty and
 * never throws into gateway boot.
 */
export async function seedTakeOnCardsDroppedOnRestart(params: {
  file?: string;
  now?: () => number;
  markExpired: (id: string, expiredAtMs: number) => void;
}): Promise<WaitingTakeOnCard[]> {
  const file = fileOf(params);
  const at = (params.now ?? Date.now)();
  try {
    return await serialized(file, async () => {
      const cards = await readCards(file);
      for (const card of cards) {
        if (!card.answered) {
          try {
            params.markExpired(card.id, at);
          } catch {
            // One card the manager refuses does not stop the others.
          }
        }
      }
      if (cards.length > 0) {
        try {
          await writeCards(file, []);
        } catch {
          // Fail closed if rewriting fails so settled cards are not re-seeded on a later boot.
          await fs.rm(file, { force: true }).catch(() => undefined);
        }
      }
      return cards;
    });
  } catch {
    return [];
  }
}

export type TakeOnRestartNoteInput = {
  kind: "system";
  type: "exec-approval";
  text: string;
  severity: "warn";
  rollupKey: string;
  modelContextLimit: 1;
  data: Record<string, unknown>;
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
};

export type TellDroppedDeps = {
  /** Close the card's own entry in the chat it sits in as expired. */
  recordEntry: (entry: {
    sessionKey: string;
    type: "exec-approval";
    text: string;
    severity: "warn";
    rollupKey: string;
    modelContextLimit: 1;
    idempotencyKey: string;
    data: Record<string, unknown>;
  }) => unknown;
  /** Queue the note as a deferred turn of the asking chat (when provenance was stamped). */
  deliverNote: (note: {
    sessionKey: string;
    idempotencyKey: string;
    steerMode: "defer";
    input: TakeOnRestartNoteInput;
    delivery: { deliver: false };
  }) => Promise<unknown>;
  /** Record the note in the asking chat without waking a turn (when no provenance was stamped). */
  recordNote: (note: {
    sessionKey: string;
    type: "exec-approval";
    text: string;
    severity: "warn";
    rollupKey: string;
    modelContextLimit: 1;
    idempotencyKey: string;
    data: Record<string, unknown>;
  }) => Promise<unknown>;
  /** Timestamp recorded on the expired card entries; defaults to Date.now(). */
  expiredAtMs?: number;
  /** Optional abort signal from bootJobs; checked between cards. */
  signal?: AbortSignal;
  /** Each step's timeout in ms; 10 seconds by default. */
  timeoutMs?: number;
};

const DEFAULT_TELL_TIMEOUT_MS = 10_000;

/** Runs one step, settled by its end or the limit, whichever comes first; never rejects. */
function bounded(step: () => unknown, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      Promise.resolve(step()).then(done, done);
    } catch {
      done();
    }
  });
}

function restartNoteText(card: WaitingTakeOnCard): string {
  // The asking agent's own wording of the card: never more than it may read.
  const quoted = `"${(card.agentLine ?? card.line).slice(0, CARD_QUOTE_MAX_CHARS)}"`;
  return card.answered
    ? `Arc restarted just after the operator said yes on the card ${quoted}, while what it asked for was being done. ` +
        "It may have been applied, or not: check before you ask again."
    : `Arc restarted while the card ${quoted} waited for the operator, so the card expired during the restart and ` +
        "nothing was changed. Ask again if it is still needed.";
}

/**
 * Boot sweep step 2 (run once the gateway is up, never awaited by boot): closes each dropped card's entry as expired
 * in the chat it sits in and tells the asking chat. Carries the asking turn's stamped provenance onto woken turns, and
 * records without waking when none was stamped. Every step is bounded and caught so this never rejects.
 */
export async function tellTakeOnCardsDroppedOnRestart(
  dropped: readonly WaitingTakeOnCard[],
  deps: TellDroppedDeps,
): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TELL_TIMEOUT_MS;
  const expiredAtMs = deps.expiredAtMs ?? Date.now();
  for (const card of dropped) {
    if (deps.signal?.aborted) {
      break;
    }
    try {
      const rollupKey = `exec-approval:${card.id}`;
      const command = card.line.slice(0, CARD_QUOTE_MAX_CHARS);
      const text = restartNoteText(card);
      const data: Record<string, unknown> = {
        source: "take-on",
        event: "expired",
        approvalId: card.id,
        reason: "restarted",
        expiredAtMs,
        openCommand: true,
        command,
        host: "gateway",
        ...(card.limitReset
          ? { limitReset: card.limitReset, limitResetOutcome: card.answered ? "unknown" : "expired" }
          : {}),
        ...(card.turnOn ? { turnOn: card.turnOn, turnOnOutcome: card.answered ? "unknown" : "restarted" } : {}),
      };
      if (!card.answered) {
        const entryData = card.cardSessionKey !== card.sessionKey ? { ...data, cardOnly: true } : data;
        await bounded(
          () =>
            deps.recordEntry({
              sessionKey: card.cardSessionKey,
              type: "exec-approval",
              text: "Expired: Arc restarted; ask again.",
              severity: "warn",
              rollupKey,
              modelContextLimit: 1,
              idempotencyKey: `exec-approval:${card.id}:restarted`,
              data: entryData,
            }),
          timeoutMs,
        );
      }
      if (deps.signal?.aborted) {
        break;
      }
      const idempotencyKey = `take-on-card:${card.id}`;
      const hasStamp = Boolean(card.origin || card.scheduledJobs?.length);
      if (!hasStamp) {
        // An input with no stamp continues whatever turn the chat had last: record it without waking a turn.
        await bounded(
          () =>
            deps.recordNote({
              sessionKey: card.sessionKey,
              type: "exec-approval",
              text,
              severity: "warn",
              rollupKey,
              modelContextLimit: 1,
              idempotencyKey,
              data,
            }),
          timeoutMs,
        );
      } else {
        const input: TakeOnRestartNoteInput = {
          kind: "system",
          type: "exec-approval",
          text,
          severity: "warn",
          rollupKey,
          modelContextLimit: 1,
          data,
          ...(card.origin ? { origin: card.origin } : {}),
          ...(card.scheduledJobs?.length ? { scheduledJobs: [...card.scheduledJobs] } : {}),
          ...(card.scheduledJobs?.length && card.scheduledJobMakers
            ? { scheduledJobMakers: card.scheduledJobMakers }
            : {}),
        };
        await bounded(
          () =>
            deps.deliverNote({
              sessionKey: card.sessionKey,
              idempotencyKey,
              steerMode: "defer",
              input,
              delivery: { deliver: false },
            }),
          timeoutMs,
        );
      }
    } catch {
      // One card failing does not stop the remaining cards from being told.
    }
  }
}
