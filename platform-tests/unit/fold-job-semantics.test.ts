/**
 * How the runtime reads a Fold indexing job (fold#41, Fold 0.5.54).
 *
 * Fold's issue #39 work changed what a job status MEANS, and every consumer
 * here was written before it:
 *
 *   paused    Fold has stopped the job because something outside it is
 *             unavailable -- an embedding provider quota, typically. It resumes
 *             the job itself when the provider recovers, keeps its checkpoint,
 *             and consumes no retry budget. It is WAITING. Reading it as a
 *             failure invents an incident; requeuing it is worse, because Fold
 *             dedupes active jobs and the requeue buys nothing at all (#681).
 *   completed A finished pass. `failed_items > 0` means those files failed
 *             PERMANENTLY -- they will not be retried until their bytes change
 *             -- and before v0.5.49 the job said "completed successfully" with
 *             no error at all, which is the silence this reading replaces.
 *   failed    Retries exhausted. This one really is a failure.
 *
 * `blocked_reason` is a column on Fold's jobs table but 0.5.54 does not put it
 * on the wire (`crates/fold-core/src/api/status.rs` `JobInfo`), so the reading
 * takes it from the top level, then from the job payload, and when neither
 * carries it says so instead of inventing `provider_unavailable`.
 *
 * Progress is clamped at 100. Fold capped it server-side in 0.5.54 (its #32),
 * but tenant sidecars are still on 0.5.50 and 0.5.52 and a resumed job that
 * re-walks checkpointed items reports more processed items than it has, which
 * a progress bar renders as 137%.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  clampFoldProgress,
  foldProgressFromItems,
  pickFoldIndexingJob,
  readFoldJob,
} from "../../runtime/src/knowledge/fold-job-status.js";
import { foldRuntimeHealthShape } from "../../runtime/src/knowledge/fold-runtime/service.js";
import type { FoldJobInfo, FoldProjectHealthResponse } from "../../runtime/src/knowledge/fold-client.js";

function job(overrides: Partial<FoldJobInfo>): FoldJobInfo {
  return {
    id: "job-1",
    job_type: "index_repo",
    status: "running",
    project_id: "pr-1",
    ...overrides,
  };
}

describe("readFoldJob", () => {
  it("reads a paused job as waiting, names the reason Fold gave, and calls it neither failed nor finished", () => {
    const reading = readFoldJob(job({ status: "paused", blocked_reason: "provider_unavailable" }));

    expect(reading.phase).toBe("waiting");
    expect(reading.waiting).toBe(true);
    expect(reading.failed).toBe(false);
    expect(reading.blockedReason).toBe("provider_unavailable");
    expect(reading.description).toBe(
      "Fold paused this indexing job because its embedding provider is unavailable, and resumes it itself when the provider recovers. Nothing to do.",
    );
  });

  it("finds the reason in the job payload when the server carries it there", () => {
    const reading = readFoldJob(job({ status: "paused", metadata: { blocked_reason: "provider_unavailable" } }));

    expect(reading.waiting).toBe(true);
    expect(reading.blockedReason).toBe("provider_unavailable");
  });

  it("still reads a bare paused job as waiting, and says the server did not give a reason", () => {
    // This is what a 0.5.54 server actually sends: status paused, no reason.
    const reading = readFoldJob(job({ status: "paused" }));

    expect(reading.phase).toBe("waiting");
    expect(reading.waiting).toBe(true);
    expect(reading.failed).toBe(false);
    expect(reading.blockedReason).toBeNull();
    expect(reading.description).toBe(
      "Fold paused this indexing job and resumes it itself; this Fold does not report why. Nothing to do.",
    );
  });

  it("treats pending and retry as waiting too", () => {
    expect(readFoldJob(job({ status: "pending" })).waiting).toBe(true);
    expect(readFoldJob(job({ status: "retry" })).waiting).toBe(true);
    expect(readFoldJob(job({ status: "pending" })).failed).toBe(false);
  });

  it("surfaces per-file failures on a completed job instead of calling it a clean pass", () => {
    const reading = readFoldJob(
      job({
        status: "completed",
        processed_items: 130,
        total_items: 133,
        failed_items: 3,
        error: null,
      }),
    );

    expect(reading.phase).toBe("done");
    expect(reading.waiting).toBe(false);
    expect(reading.failed).toBe(false);
    expect(reading.failedItems).toBe(3);
    expect(reading.description).toBe(
      "Fold finished this pass, but 3 file(s) could not be indexed; those failures stay until the files change. The index health report lists them with a reason for each.",
    );
  });

  it("treats completed-with-failures as a normal outcome and not as a stuck job", () => {
    // From Fold 0.5.58 a reindex whose only failures are files already recorded
    // as failing completes carrying their count instead of failing and being
    // retried three times. That is the SIGNAL for persistent per-file failures,
    // so nothing here may read it as an incident.
    const reading = readFoldJob(job({ status: "completed", failed_items: 2, processed_items: 70, total_items: 70 }));

    expect(reading.phase).toBe("done");
    expect(reading.failed).toBe(false);
    expect(reading.waiting).toBe(false);
    expect(reading.progressPercent).toBe(100);
    expect(reading.description).toContain("The index health report lists them");
    expect(reading.description).not.toMatch(/gave up|stuck|retry/iu);
  });

  it("reports a clean completed job as done with nothing to report", () => {
    const reading = readFoldJob(job({ status: "completed", processed_items: 5, total_items: 5, failed_items: 0 }));

    expect(reading.phase).toBe("done");
    expect(reading.failedItems).toBe(0);
    expect(reading.progressPercent).toBe(100);
    expect(reading.description).toBe("Fold finished this pass.");
  });

  it("reports a failed job from its status and counts, never from the error text", () => {
    // Fold's issue #47 (0.5.58) strips raw failure text from the project
    // status, detail and health bodies, because a provider error can carry the
    // operator's account identifiers, billing state and occasionally a key
    // fragment. Tenants pull `fold:latest` on their next restart, so a sentence
    // built from that text goes blank on a roll; it is also the text that must
    // not reach a surface every project member can read.
    const reading = readFoldJob(
      job({ status: "failed", failed_items: 2, error: "gemini: dunning decision is deny for project projects/42" }),
    );

    expect(reading.phase).toBe("failed");
    expect(reading.failed).toBe(true);
    expect(reading.waiting).toBe(false);
    expect(reading).not.toHaveProperty("error");
    expect(reading.description).toBe(
      "Fold gave up on this indexing job after exhausting its retries. 2 file(s) failed. The job logs carry the cause.",
    );
    expect(reading.description).not.toContain("dunning");
  });

  it("describes a failed job with no failed files without inventing a count", () => {
    expect(readFoldJob(job({ status: "failed" })).description).toBe(
      "Fold gave up on this indexing job after exhausting its retries. The job logs carry the cause.",
    );
  });

  it("never reports progress above 100, whatever the server says", () => {
    expect(readFoldJob(job({ status: "running", progress: 137 })).progressPercent).toBe(100);
    expect(readFoldJob(job({ status: "running", progress: -4 })).progressPercent).toBe(0);
    // No percentage on the wire: derived from the items, and clamped there too.
    expect(readFoldJob(job({ status: "running", processed_items: 3, total_items: 4 })).progressPercent).toBe(75);
    expect(readFoldJob(job({ status: "running", processed_items: 9, total_items: 4 })).progressPercent).toBe(100);
    expect(readFoldJob(job({ status: "running" })).progressPercent).toBeNull();
  });
});

describe("clampFoldProgress / foldProgressFromItems", () => {
  it("clamps into 0..100 and refuses anything that is not a finite number", () => {
    expect(clampFoldProgress(0)).toBe(0);
    expect(clampFoldProgress(42)).toBe(42);
    expect(clampFoldProgress(100)).toBe(100);
    expect(clampFoldProgress(101)).toBe(100);
    expect(clampFoldProgress(-1)).toBe(0);
    expect(clampFoldProgress(Number.NaN)).toBeNull();
    expect(clampFoldProgress(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampFoldProgress(null)).toBeNull();
    expect(clampFoldProgress("80")).toBeNull();
  });

  it("derives a percentage from items, and treats an empty job as complete", () => {
    expect(foldProgressFromItems(1, 4)).toBe(25);
    expect(foldProgressFromItems(0, 0)).toBe(100);
    expect(foldProgressFromItems(3, null)).toBeNull();
    expect(foldProgressFromItems(null, 4)).toBeNull();
  });
});

describe("pickFoldIndexingJob", () => {
  const paused = job({ id: "job-paused", status: "paused" });
  const done = job({ id: "job-done", status: "completed", failed_items: 1 });

  it("prefers the job the project health names as current", () => {
    expect(pickFoldIndexingJob([done, paused], "job-paused")?.id).toBe("job-paused");
  });

  it("falls back to the first job the server listed when no job is current", () => {
    // Fold lists jobs newest first, so the head is the most recent pass and
    // the only one whose failed_items still describes the index.
    expect(pickFoldIndexingJob([done, paused], null)?.id).toBe("job-done");
    expect(pickFoldIndexingJob([], null)).toBeNull();
    expect(pickFoldIndexingJob(null, "job-paused")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The shape the UI status route (fold.runtime.health / /admin/fold) is served
// ---------------------------------------------------------------------------

function healthResponse(indexing: Partial<FoldProjectHealthResponse["indexing"]>): FoldProjectHealthResponse {
  return {
    project: { id: "pr-1", slug: "kb", name: "KB" },
    status: "indexing",
    activity: "indexing",
    description: "Indexing",
    pause: {
      paused: false,
      phase: "active",
      paused_at: null,
      until: null,
      automatic_resume: false,
      deferred_work: { files: false, commits: false, full_reindex: false, full_commit_sync: false },
    },
    queue: { pending: 0, running: 1, retrying: 0, paused: 0, waiting: 0, failed_last_24_hours: 0 },
    indexing: {
      in_progress: true,
      job_id: "job-paused",
      processed_items: 137,
      total_items: 100,
      progress_percent: 137,
      last_indexed_at: null,
      token_usage: null,
      ...indexing,
    },
    errors: { count_last_24_hours: 0, last_error_at: null, issues: [] },
    checked_at: "2026-09-03T12:00:00Z",
  };
}

describe("foldRuntimeHealthShape", () => {
  it("clamps the progress the sidecar reported and hands the UI a job reading", () => {
    const shaped = foldRuntimeHealthShape({
      health: healthResponse({}),
      stats: null,
      jobs: [job({ id: "job-paused", status: "paused", blocked_reason: "provider_unavailable" })],
    });

    expect(shaped.health.indexing.progress_percent).toBe(100);
    expect(shaped.last_job).toMatchObject({
      id: "job-paused",
      phase: "waiting",
      waiting: true,
      failed: false,
      blockedReason: "provider_unavailable",
    });
  });

  it("surfaces the failed files of the last completed pass", () => {
    const shaped = foldRuntimeHealthShape({
      health: healthResponse({ in_progress: false, job_id: null, progress_percent: null }),
      stats: null,
      jobs: [job({ id: "job-done", status: "completed", failed_items: 3, processed_items: 130, total_items: 133 })],
    });

    expect(shaped.health.indexing.progress_percent).toBeNull();
    expect(shaped.last_job).toMatchObject({ id: "job-done", phase: "done", failedItems: 3 });
  });

  it("says nothing about jobs when the server would not list them", () => {
    const shaped = foldRuntimeHealthShape({ health: healthResponse({}), stats: null, jobs: null });

    expect(shaped.last_job).toBeNull();
    // The clamp still applies: it is a property of the health body, not of
    // whether the jobs call happened to succeed.
    expect(shaped.health.indexing.progress_percent).toBe(100);
  });
});

/**
 * Fold 0.5.58 takes raw failure text off the routes this runtime reads:
 * `recent_jobs[].error` on the project status and the `error` field on the heal
 * shape (its issue #47). Tenants pull `fold:latest` on their next restart, so a
 * surface built on that text does not break on a release anybody schedules --
 * it breaks on a roll. It is also text that must not reach a surface every
 * project member can read: a provider error can carry the operator's account
 * identifiers, billing state and occasionally a key fragment.
 *
 * A source guard rather than a behaviour test, because the failure it prevents
 * is somebody helpfully wiring the field back in, and by then the sentence
 * reads fine in every test that does not have a 0.5.58 server behind it.
 */
describe("no Fold job error text on the health path", () => {
  const knowledge = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../runtime/src/knowledge");

  function sources(): Array<{ file: string; text: string }> {
    const walk = (dir: string): string[] =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((entry) =>
          entry.isDirectory()
            ? walk(path.join(dir, entry.name))
            : entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
              ? [path.join(dir, entry.name)]
              : [],
        );
    return walk(knowledge).map((file) => ({ file: path.relative(knowledge, file), text: fs.readFileSync(file, "utf8") }));
  }

  it("reads `recent_jobs` nowhere in the knowledge layer", () => {
    for (const { file, text } of sources()) {
      // Comments are allowed to name the field; code is not.
      const code = text.replaceAll(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
      expect(code, `${file} reads recent_jobs, which fold 0.5.58 strips of its error text`).not.toContain(
        "recent_jobs",
      );
    }
  });

  it("builds no job sentence from a job's error field", () => {
    const reader = sources().find((entry) => entry.file === "fold-job-status.ts");
    expect(reader).toBeDefined();
    const code = (reader?.text ?? "").replaceAll(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
    expect(code).not.toContain("job.error");
    expect(code).not.toContain("reading.error");
  });
});
