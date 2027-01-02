/**
 * The scheduled jobs a turn descends from, by id: the job whose run it is, the
 * timer whose callback started it, the jobs whose events woke its heartbeat,
 * or the jobs a message it took was sent on behalf of. Read once with the
 * turn's origin (`agents/turn-origin.ts`), held with it for the run, and
 * copied onto every message the turn sends another session, as the origin is
 * (`sessions/message-origin.ts`, `turnProvenanceStamp`).
 *
 * It exists for one rule: a scheduled job's turn gives a coding harness work
 * only when the job's maker could start it
 * (`agents/harness-permissions/scheduled.ts`). Carried here, the rule sees
 * the job whatever the shape of the sending session's key: a job bound to a
 * chat runs under that chat's own key (the review of lane G, N1). An id can
 * only add jobs to judge, never take one away, so a caller naming more than
 * it ran for can only be refused more; a list too long to judge is refused.
 * Each id travels with the maker stamp the runtime took from its job as it
 * fired (`ScheduledJobMakerStamp`), so the rule never needs the stored job.
 */

/**
 * The most job ids one turn may carry and still be judged. A list is never
 * cut silently (the review of lane G, L1): it keeps one id past
 * the limit, and a list that long is overflowed, which a harness rule refuses
 * (`scheduledJobsOverflowed`).
 */
export const MAX_TURN_SCHEDULED_JOBS = 16;

/** The longest list kept: the limit and one more, which marks it overflowed. */
export const MAX_KEPT_TURN_SCHEDULED_JOBS = MAX_TURN_SCHEDULED_JOBS + 1;

/** The job ids in a stored or stated value: non-empty strings, once each, at most the kept length. */
export function normalizeScheduledJobs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return mergeScheduledJobs(value.filter((id): id is string => typeof id === "string"));
}

/** Pure. The union of job id lists, in order, trimmed and once each; undefined when it is empty. */
export function mergeScheduledJobs(...lists: ReadonlyArray<readonly string[] | undefined>): string[] | undefined {
  const merged: string[] = [];
  for (const list of lists) {
    for (const raw of list ?? []) {
      const id = raw.trim();
      if (id && !merged.includes(id) && merged.length < MAX_KEPT_TURN_SCHEDULED_JOBS) {
        merged.push(id);
      }
    }
  }
  return merged.length > 0 ? merged : undefined;
}

/** Pure. Whether a list has more jobs than can be judged, so some were not kept: it is refused, never cut. */
export function scheduledJobsOverflowed(jobs: readonly string[] | undefined): boolean {
  return (jobs?.length ?? 0) > MAX_TURN_SCHEDULED_JOBS;
}

/**
 * Pure. The scheduled jobs a stored turn record carries: its `scheduledJobs`,
 * and the single `scheduledJob` id an older build wrote before
 * the list. That build
 * may have reached an instance, so a last turn it stored there is read as the
 * one job it named; the old name can go once no stored last turn can hold it.
 */
export function storedTurnScheduledJobs(record: Readonly<Record<string, unknown>> | undefined): string[] | undefined {
  const legacy = typeof record?.scheduledJob === "string" ? [record.scheduledJob] : undefined;
  return mergeScheduledJobs(normalizeScheduledJobs(record?.scheduledJobs), legacy);
}

/**
 * What the runtime recorded of a scheduled job when it fired, carried with its
 * id wherever the id goes: the job's own two maker stamps (`writtenBy`,
 * `makerSessionKey`, `cron/types-shared.ts`) and whether it is a timer, copied
 * from the job by the scheduler as it fires (`cron/scheduled-lineage.ts`). The
 * harness rule reads it as it reads a stored job
 * (`agents/harness-permissions/scheduled.ts`), so it never needs the stored
 * job, which a one-shot timer no longer is by the time its turn sends anything
 * on (Frank, 23 Nov 2026: "the timer ofc should carry the owner mark right?").
 * An empty stamp is a job that recorded no maker.
 *
 * WHO MAY WRITE IT. Unlike a job id, a stamp lets a turn through, so it is the
 * runtime's alone: the scheduler stamps it, every hop copies it, and every door
 * a client can reach refuses it from any caller but the runtime's own
 * connection (the `agent` method, `sessions.patch`, `cron.add` and
 * `cron.update`). No tool takes one from a model.
 */
export type ScheduledJobMakerStamp = {
  writtenBy?: "operator";
  makerSessionKey?: string;
  timer?: true;
};

/** What every door a client can reach answers a caller that states a maker stamp. */
export const SCHEDULED_JOB_MAKERS_NOT_STATED =
  "a scheduled job's maker is stamped by the runtime as the job fires, not by this caller.";

/** The maker stamps a turn carries, by job id. */
export type ScheduledJobMakers = Readonly<Record<string, ScheduledJobMakerStamp>>;

/** Anything that carries a turn's scheduled jobs: their ids, and by id the maker stamped as each fired. */
export type ScheduledJobsCarrier = {
  readonly scheduledJobs?: readonly string[];
  readonly scheduledJobMakers?: ScheduledJobMakers;
  /**
   * Of `scheduledJobs`, those the carrier only received, in a message another session sent: the turn that message
   * woke is judged by them, but they go no further (A-1125-28). `scheduledJobsStamp` leaves them out, so nothing that
   * turn sends, starts, schedules or records carries them on.
   */
  readonly receivedScheduledJobs?: readonly string[];
};

/** The fields a carrier stamps onto a message, a turn or a row: none for a turn with no jobs. */
export type ScheduledJobsStamp = { scheduledJobs?: string[]; scheduledJobMakers?: ScheduledJobMakers };

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One stamp as stored or stated: the operator's mark, a session key and the timer mark; anything else is dropped. */
export function normalizeScheduledJobMakerStamp(value: unknown): ScheduledJobMakerStamp | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const sessionKey = typeof value.makerSessionKey === "string" ? value.makerSessionKey.trim() : "";
  return {
    ...(value.writtenBy === "operator" ? { writtenBy: "operator" as const } : {}),
    ...(sessionKey ? { makerSessionKey: sessionKey } : {}),
    ...(value.timer === true ? { timer: true as const } : {}),
  };
}

const sameStamp = (a: ScheduledJobMakerStamp, b: ScheduledJobMakerStamp) =>
  a.writtenBy === b.writtenBy && a.makerSessionKey === b.makerSessionKey && a.timer === b.timer;

/** Pure. Whether two optional maker stamps are both absent or carry the exact same fields. */
export function sameScheduledJobMakerStamp(
  a: ScheduledJobMakerStamp | undefined,
  b: ScheduledJobMakerStamp | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return sameStamp(a, b);
}

/** Each id's stamp, where every map that stamps it agrees; stamps that disagree leave the id unstamped. */
function agreedStamps(maps: ReadonlyArray<unknown>): Map<string, ScheduledJobMakerStamp | "disagree"> {
  const stamps = new Map<string, ScheduledJobMakerStamp | "disagree">();
  for (const map of maps) {
    if (!isPlainRecord(map)) {
      continue;
    }
    for (const [rawId, rawStamp] of Object.entries(map)) {
      const id = rawId.trim();
      const stamp = normalizeScheduledJobMakerStamp(rawStamp);
      if (!id || !stamp) {
        continue;
      }
      const seen = stamps.get(id);
      stamps.set(id, seen === undefined || (seen !== "disagree" && sameStamp(seen, stamp)) ? stamp : "disagree");
    }
  }
  return stamps;
}

/** The ids of several lists as one, and each kept id's stamp from the maps (stored or stated) where they agree. */
function mergeLineage(
  idLists: ReadonlyArray<readonly string[] | undefined>,
  makerMaps: ReadonlyArray<unknown>,
): ScheduledJobsStamp {
  const jobs = mergeScheduledJobs(...idLists);
  if (!jobs) {
    return {};
  }
  const stamps = agreedStamps(makerMaps);
  const kept: Array<[string, ScheduledJobMakerStamp]> = [];
  for (const id of jobs) {
    const stamp = stamps.get(id);
    if (stamp && stamp !== "disagree") {
      kept.push([id, stamp]);
    }
  }
  // `Object.fromEntries` defines each id as an own field, so an id such as `__proto__` stays an id.
  return { scheduledJobs: jobs, ...(kept.length > 0 ? { scheduledJobMakers: Object.fromEntries(kept) } : {}) };
}

/**
 * Pure. Several carriers as one: their ids merged as `mergeScheduledJobs`
 * merges them, and each kept id's stamp where the carriers that stamp it agree.
 * Stamps that disagree, which no hop of the runtime's makes, leave the job
 * unstamped, so it is judged as stored, and refused when it is gone. A stamp
 * for an id no carrier lists is dropped.
 */
export function mergeScheduledJobsCarriers(
  ...carriers: ReadonlyArray<ScheduledJobsCarrier | undefined>
): ScheduledJobsStamp {
  return mergeLineage(
    carriers.map((carrier) => carrier?.scheduledJobs),
    carriers.map((carrier) => carrier?.scheduledJobMakers),
  );
}

/**
 * The fields a message's provenance, a turn or a row carries: the jobs and
 * their stamps, cleaned, or nothing when there are none. Every hop stamps
 * through this or `turnProvenanceStamp`, so neither half is dropped on the way.
 */
export function scheduledJobsStamp(carrier: ScheduledJobsCarrier | undefined): ScheduledJobsStamp {
  const stamp = mergeScheduledJobsCarriers(carrier);
  const received = carrier?.receivedScheduledJobs;
  return received?.length ? withoutScheduledJobs(stamp, received) : stamp;
}

/** Pure. A stamp without the given jobs, and without their maker stamps. */
export function withoutScheduledJobs(stamp: ScheduledJobsStamp, drop: readonly string[]): ScheduledJobsStamp {
  const dropped = new Set(drop.map((id) => id.toLowerCase()));
  const kept = (stamp.scheduledJobs ?? []).filter((id) => !dropped.has(id.toLowerCase()));
  if (kept.length === 0) {
    return {};
  }
  const makers = stamp.scheduledJobMakers
    ? Object.fromEntries(Object.entries(stamp.scheduledJobMakers).filter(([id]) => !dropped.has(id.toLowerCase())))
    : undefined;
  return {
    scheduledJobs: kept,
    ...(makers && Object.keys(makers).length > 0 ? { scheduledJobMakers: makers as ScheduledJobMakers } : {}),
  };
}

/** Pure. A stored or stated carrier (a row, a provenance, a job's lineage), cleaned. */
export function normalizeScheduledJobsCarrier(record: unknown): ScheduledJobsStamp {
  return isPlainRecord(record)
    ? mergeLineage([normalizeScheduledJobs(record.scheduledJobs)], [record.scheduledJobMakers])
    : {};
}

/** The stamp a carrier holds for a job, or undefined when it holds none (an older build's, or one in dispute). */
export function scheduledJobMakerStampOf(
  makers: ScheduledJobMakers | undefined,
  jobId: string,
): ScheduledJobMakerStamp | undefined {
  return makers && Object.hasOwn(makers, jobId) ? makers[jobId] : undefined;
}

/**
 * Pure. What a timer's callback entry carries (`cron/service/timer.ts` puts it
 * in the entry's data): the timer, the jobs the turn that set it descends from
 * (`parentJobs`), and their stamps. An entry an older build queued has no
 * stamps but the timer's own session stamp (`makerSessionKey`), which is read
 * as the timer's; one with neither leaves the timer to be judged as stored.
 */
export function timerCallbackScheduledJobs(data: unknown): ScheduledJobsStamp {
  if (!isPlainRecord(data)) {
    return {};
  }
  const timerId = typeof data.timerId === "string" ? data.timerId.trim() : "";
  if (!timerId) {
    return {};
  }
  const legacyMaker = typeof data.makerSessionKey === "string" ? data.makerSessionKey.trim() : "";
  const makers = isPlainRecord(data.scheduledJobMakers)
    ? data.scheduledJobMakers
    : legacyMaker
      ? { [timerId]: { makerSessionKey: legacyMaker, timer: true } }
      : undefined;
  return mergeLineage([[timerId], normalizeScheduledJobs(data.parentJobs)], [makers]);
}

/**
 * Pure. The job a scheduled event belongs to, from the context key the
 * scheduler enqueues it under (`cron:<jobId>`, `cron/service/timer.ts`; a
 * notice about the job adds a suffix, `cron:<jobId>:auto-disabled`), or none.
 */
export function scheduledJobOfEventContext(contextKey: string | null | undefined): string | undefined {
  const match = /^cron:([^:]+)/.exec(contextKey ?? "");
  return match?.[1]?.trim() || undefined;
}
