import { listJobs } from "../../../jobs/store/jobs.js";

const JOB_STATUSES = ["active", "completed", "cancelled", "archived"] as const;
type JobStatusFilter = (typeof JOB_STATUSES)[number] | "all";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/**
 * The list an agent reads to answer "is there an open job for this already?".
 * Active jobs newest first by default: a tenant with two hundred finished
 * jobs paid 58 KB per call for the whole history when the question was
 * about the one job still running (ai.host.example.com, 2026-09-16). `status`,
 * `keywords` and `limit` widen or narrow the page, and the answer says how
 * many rows it left out so a wider ask is a choice, not a guess.
 */
export function createJobListTool() {
  return {
    name: "job_list",
    label: "List Jobs",
    description:
      "List jobs, newest first, with coordinator and member summary. Active jobs by default; " +
      "`status` (active, completed, cancelled, archived, all) and `keywords` (every word must appear in the title or description) narrow it; " +
      "with keywords the best matches come first. `limit` and `offset` page through the rest. " +
      "The answer counts every job by status and says how many rows it left out and where the next page starts.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...JOB_STATUSES, "all"],
          description: "Which jobs to list. Default: active.",
        },
        keywords: {
          type: "string",
          description:
            "Words that must all appear in the job's title, short description or description (case-insensitive).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Rows to return. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Rows to skip before the page, for the next page of a longer list. Default 0.",
        },
      },
    },
    async execute(_id?: string, params?: Record<string, unknown>) {
      const requestedStatus = typeof params?.status === "string" ? params.status.trim().toLowerCase() : "";
      const status: JobStatusFilter =
        requestedStatus === "all" || (JOB_STATUSES as readonly string[]).includes(requestedStatus)
          ? (requestedStatus as JobStatusFilter)
          : "active";
      const keywords =
        typeof params?.keywords === "string" ? params.keywords.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const requestedLimit =
        typeof params?.limit === "number" && Number.isFinite(params.limit) ? Math.floor(params.limit) : DEFAULT_LIMIT;
      const limit = Math.min(MAX_LIMIT, Math.max(1, requestedLimit));
      const requestedOffset =
        typeof params?.offset === "number" && Number.isFinite(params.offset) ? Math.floor(params.offset) : 0;
      const offset = Math.max(0, requestedOffset);

      const jobs = await listJobs();
      const byStatus: Record<string, number> = {};
      for (const job of jobs) {
        byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
      }
      // With keywords the best match leads (a word in the title outranks one
      // in the description); without them the newest job leads. The score
      // rides each row as `relevance`, so the tier a row sits in can be read
      // from the answer rather than inferred from the order: a page whose
      // matches all sit in the title reads as recency order, and without the
      // number that is indistinguishable from no ranking at all (ai.host.example.com,
      // 0.3.244 shakedown, abnormality 10).
      const relevance = (job: (typeof jobs)[number]): number => {
        const title = job.title.toLowerCase();
        const short = (job.shortDescription ?? "").toLowerCase();
        const description = (job.description ?? "").toLowerCase();
        let score = 0;
        for (const word of keywords) {
          if (title.includes(word)) {
            score += 3;
          } else if (short.includes(word)) {
            score += 2;
          } else if (description.includes(word)) {
            score += 1;
          }
        }
        return score;
      };
      const matching = jobs
        .filter((job) => status === "all" || job.status === status)
        .filter((job) => {
          if (keywords.length === 0) {
            return true;
          }
          const haystack = `${job.title} ${job.shortDescription ?? ""} ${job.description ?? ""}`.toLowerCase();
          return keywords.every((word) => haystack.includes(word));
        })
        .map((job) => ({ job, relevance: relevance(job) }))
        .toSorted(
          (a, b) => b.relevance - a.relevance || String(b.job.updatedAt).localeCompare(String(a.job.updatedAt)),
        );
      const page = matching.slice(offset, offset + limit).map(({ job, relevance }) => ({
        id: job.id,
        title: job.title,
        status: job.status,
        coordinatorRole: job.team.coordinator.role,
        coordinatorMode: job.team.coordinator.mode,
        memberCount: job.team.members.length,
        runCount: job.runs.length,
        updatedAt: job.updatedAt,
        ...(keywords.length > 0 ? { relevance } : {}),
      }));
      const leftOut = Math.max(0, matching.length - offset - page.length);
      const note =
        leftOut > 0
          ? `${leftOut} more ${status === "all" ? "" : `${status} `}job(s) match; next page: offset: ${offset + page.length}, or narrow with keywords.`
          : status === "all"
            ? undefined
            : `Only ${status} jobs are listed; status: "all" or another status widens it.`;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                shown: page.length,
                matching: matching.length,
                total: jobs.length,
                offset,
                truncated: leftOut > 0,
                byStatus,
                ...(note ? { note } : {}),
                jobs: page,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
