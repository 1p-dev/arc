import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { checkCronDeliveryResolvable } from "../../cron/delivery-preflight.js";
import { normalizeCronJobCreate, normalizeCronJobPatch } from "../../cron/normalize.js";
import { readCronRunLogEntriesPage, readCronRunLogEntriesPageAll, resolveCronRunLogPath } from "../../cron/run-log.js";
import { applyJobPatch } from "../../cron/service/jobs.js";
import type { CronJob, CronJobCreate, CronJobPatch } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { projectMembershipSet, reconcileProjectEntityIds } from "../../projects/store.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateCronAddParams,
  validateCronListParams,
  validateCronRemoveParams,
  validateCronRunParams,
  validateCronRunsParams,
  validateCronStatusParams,
  validateCronUpdateParams,
  validateWakeParams,
} from "../protocol/index.js";
import { cronEmptyPatchMessage, cronParamsErrorMessage } from "./cron-param-errors.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Does this patch restate where the task delivers? Only then is the merged job
 * re-checked -- an edit to a schedule or a name must not fail on a destination
 * the job has carried since before the check existed.
 */
function patchTouchesDestination(patch: CronJobPatch): boolean {
  if (patch.delivery !== undefined || patch.sessionTarget !== undefined) {
    return true;
  }
  if ("sessionKey" in patch) {
    return true;
  }
  const payload = patch.payload as { channel?: unknown; to?: unknown; deliver?: unknown } | undefined;
  return Boolean(
    payload && (payload.channel !== undefined || payload.to !== undefined || payload.deliver !== undefined),
  );
}

/**
 * The job as it would be after the patch. Applying the patch to a copy is the
 * only honest way to check it: delivery merges field by field, and the legacy
 * payload fields rewrite it too. A patch the service itself would reject is
 * left to the service to reject, with its own message.
 */
function mergeJobPatchForPreflight(job: CronJob, patch: CronJobPatch): CronJob | undefined {
  try {
    const copy = structuredClone(job);
    applyJobPatch(copy, patch);
    return copy;
  } catch {
    return undefined;
  }
}

export const cronHandlers: GatewayRequestHandlers = {
  wake: ({ params, respond, context }) => {
    if (!validateWakeParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid wake params: ${formatValidationErrors(validateWakeParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      mode: "now" | "next-sentry";
      text: string;
    };
    const result = context.cron.wake({ mode: p.mode, text: p.text });
    respond(true, result, undefined);
  },
  "cron.list": async ({ params, respond, context }) => {
    if (!validateCronListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid cron.list params: ${formatValidationErrors(validateCronListParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      projectId?: string;
      includeDisabled?: boolean;
      limit?: number;
      offset?: number;
      query?: string;
      enabled?: "all" | "enabled" | "disabled";
      sortBy?: "nextRunAtMs" | "updatedAtMs" | "name";
      sortDir?: "asc" | "desc";
    };
    let projectJobIds: Set<string> | undefined;
    if (p.projectId) {
      const allJobs = await context.cron.list({ includeDisabled: true });
      reconcileProjectEntityIds(
        "scheduled_task",
        allJobs.map((job) => job.id),
      );
      projectJobIds = projectMembershipSet(p.projectId, "scheduled_task");
    }
    const page = await context.cron.listPage({
      includeDisabled: p.includeDisabled,
      limit: p.limit,
      offset: p.offset,
      query: p.query,
      enabled: p.enabled,
      sortBy: p.sortBy,
      sortDir: p.sortDir,
      ids: projectJobIds,
    });
    respond(true, page, undefined);
  },
  "cron.status": async ({ params, respond, context }) => {
    if (!validateCronStatusParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid cron.status params: ${formatValidationErrors(validateCronStatusParams.errors)}`,
        ),
      );
      return;
    }
    const status = await context.cron.status();
    respond(true, status, undefined);
  },
  "cron.add": async ({ params, respond, context }) => {
    const sessionKey =
      typeof (params as { sessionKey?: unknown } | null)?.sessionKey === "string"
        ? (params as { sessionKey: string }).sessionKey
        : undefined;
    const normalized =
      normalizeCronJobCreate(params, {
        sessionContext: { sessionKey },
      }) ?? params;
    if (!validateCronAddParams(normalized)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          cronParamsErrorMessage({
            method: "cron.add",
            schema: validateCronAddParams.schema,
            params: normalized,
            errors: validateCronAddParams.errors,
          }),
        ),
      );
      return;
    }
    const jobCreate = normalized as unknown as CronJobCreate;
    const timestampValidation = validateScheduleTimestamp(jobCreate.schedule);
    if (!timestampValidation.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, timestampValidation.message));
      return;
    }
    // Refuse a task that cannot reach the destination it claims, while the
    // person who asked for it is still here to hear why (#482).
    const cfg = loadConfig();
    const deliveryPreflight = await checkCronDeliveryResolvable({
      cfg,
      agentId: jobCreate.agentId?.trim() || resolveDefaultAgentId(cfg),
      job: jobCreate,
    });
    if (!deliveryPreflight.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deliveryPreflight.reason));
      return;
    }
    const job = await context.cron.add(jobCreate);
    // The jobId rides the MESSAGE, not only the structured field: the operator
    // log renders the message alone, so three `cron: job created` lines about
    // three different jobs were indistinguishable from three about one. That is
    // how the v0.3.193 shakedown read a run's adds and updates as a single
    // mislabelled action (N10, which does not otherwise reproduce).
    context.logGateway.info(`cron: job created ${job.id}`, { jobId: job.id, schedule: jobCreate.schedule });
    respond(true, job, undefined);
  },
  "cron.update": async ({ params, respond, context }) => {
    const normalizedPatch = normalizeCronJobPatch((params as { patch?: unknown } | null)?.patch);
    const candidate =
      normalizedPatch && typeof params === "object" && params !== null ? { ...params, patch: normalizedPatch } : params;
    if (!validateCronUpdateParams(candidate)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          cronParamsErrorMessage({
            method: "cron.update",
            schema: validateCronUpdateParams.schema,
            params: candidate,
            errors: validateCronUpdateParams.errors,
          }),
        ),
      );
      return;
    }
    const p = candidate as {
      id?: string;
      jobId?: string;
      patch: Record<string, unknown>;
    };
    const jobId = p.id ?? p.jobId;
    if (!jobId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.update params: missing id"));
      return;
    }
    const patch = p.patch as unknown as CronJobPatch;
    // A patch that applies nothing is refused rather than answered ok. The
    // normaliser strips the legacy top-level agent-turn fields once it has
    // copied them into an `agentTurn` payload, and a patch with no payload has
    // nothing to copy them into -- so `{ patch: { model: "x" } }` reached the
    // store as `{}` and the caller was told the update succeeded (0.3.194
    // shakedown, N3). `easy cron edit <id>` with no flags landed here too.
    if (!Object.keys(patch as Record<string, unknown>).length) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          cronEmptyPatchMessage({
            method: "cron.update",
            schema: validateCronUpdateParams.schema,
            rawPatch: (params as { patch?: unknown } | null)?.patch,
          }),
        ),
      );
      return;
    }
    if (patch.schedule) {
      const timestampValidation = validateScheduleTimestamp(patch.schedule);
      if (!timestampValidation.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, timestampValidation.message));
        return;
      }
    }
    // Editing where a task delivers goes through the same check as creating it:
    // otherwise the guard holds only for tasks nobody ever edits (#482/#532).
    if (patchTouchesDestination(patch)) {
      const jobs = await context.cron.list({ includeDisabled: true });
      const current = jobs.find((entry) => entry.id === jobId);
      const merged = current ? mergeJobPatchForPreflight(current, patch) : undefined;
      if (merged) {
        const cfg = loadConfig();
        const deliveryPreflight = await checkCronDeliveryResolvable({
          cfg,
          agentId: merged.agentId?.trim() || resolveDefaultAgentId(cfg),
          job: merged,
        });
        if (!deliveryPreflight.ok) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deliveryPreflight.reason));
          return;
        }
      }
    }
    const job = await context.cron.update(jobId, patch);
    context.logGateway.info(`cron: job updated ${jobId}`, { jobId });
    respond(true, job, undefined);
  },
  "cron.remove": async ({ params, respond, context }) => {
    if (!validateCronRemoveParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          cronParamsErrorMessage({
            method: "cron.remove",
            schema: validateCronRemoveParams.schema,
            params,
            errors: validateCronRemoveParams.errors,
          }),
        ),
      );
      return;
    }
    const p = params as { id?: string; jobId?: string };
    const jobId = p.id ?? p.jobId;
    if (!jobId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.remove params: missing id"));
      return;
    }
    const result = await context.cron.remove(jobId);
    if (result.removed) {
      context.logGateway.info(`cron: job removed ${jobId}`, { jobId });
    }
    respond(true, result, undefined);
  },
  // Agent-driven bounded retries: a running cron job increments its own durable
  // attempt counter (resolved server-side, atomic under the store lock) and reads
  // back the count + whether it has hit an optional `max`. Inline-validated (no
  // generated typebox validator) -- the only params are an id and an optional max.
  "cron.attempt": async ({ params, respond, context }) => {
    const p = (params ?? {}) as { id?: string; jobId?: string; max?: number };
    const jobId =
      typeof p.id === "string" && p.id.trim()
        ? p.id.trim()
        : typeof p.jobId === "string" && p.jobId.trim()
          ? p.jobId.trim()
          : undefined;
    if (!jobId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.attempt params: missing id"));
      return;
    }
    const max = typeof p.max === "number" && Number.isFinite(p.max) ? Math.floor(p.max) : undefined;
    const result = await context.cron.attempt(jobId, max !== undefined ? { max } : undefined);
    respond(true, result, undefined);
  },
  "cron.resetAttempts": async ({ params, respond, context }) => {
    const p = (params ?? {}) as { id?: string; jobId?: string };
    const jobId =
      typeof p.id === "string" && p.id.trim()
        ? p.id.trim()
        : typeof p.jobId === "string" && p.jobId.trim()
          ? p.jobId.trim()
          : undefined;
    if (!jobId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.resetAttempts params: missing id"),
      );
      return;
    }
    const result = await context.cron.resetAttempts(jobId);
    respond(true, result, undefined);
  },
  "cron.run": async ({ params, respond, context }) => {
    if (!validateCronRunParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          cronParamsErrorMessage({
            method: "cron.run",
            schema: validateCronRunParams.schema,
            params,
            errors: validateCronRunParams.errors,
          }),
        ),
      );
      return;
    }
    const p = params as { id?: string; jobId?: string; mode?: "due" | "force" };
    const jobId = p.id ?? p.jobId;
    if (!jobId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.run params: missing id"));
      return;
    }
    const result = await context.cron.enqueueRun(jobId, p.mode ?? "force");
    respond(true, result, undefined);
  },
  "cron.runs": async ({ params, respond, context }) => {
    if (!validateCronRunsParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid cron.runs params: ${formatValidationErrors(validateCronRunsParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      projectId?: string;
      scope?: "job" | "all";
      id?: string;
      jobId?: string;
      limit?: number;
      offset?: number;
      statuses?: Array<"ok" | "error" | "skipped">;
      status?: "all" | "ok" | "error" | "skipped";
      deliveryStatuses?: Array<"delivered" | "not-delivered" | "unknown" | "not-requested">;
      deliveryStatus?: "delivered" | "not-delivered" | "unknown" | "not-requested";
      query?: string;
      sortDir?: "asc" | "desc";
    };
    const explicitScope = p.scope;
    const jobId = p.id ?? p.jobId;
    const scope: "job" | "all" = explicitScope ?? (jobId ? "job" : "all");
    if (scope === "job" && !jobId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.runs params: missing id"));
      return;
    }
    let projectJobIds: Set<string> | undefined;
    let allJobs: Awaited<ReturnType<typeof context.cron.list>> | undefined;
    if (p.projectId) {
      allJobs = await context.cron.list({ includeDisabled: true });
      reconcileProjectEntityIds(
        "scheduled_task",
        allJobs.map((job) => job.id),
      );
      projectJobIds = projectMembershipSet(p.projectId, "scheduled_task");
    }
    if (scope === "all") {
      const jobs = (allJobs ?? (await context.cron.list({ includeDisabled: true }))).filter(
        (job) => !projectJobIds || projectJobIds.has(job.id),
      );
      const jobNameById = Object.fromEntries(
        jobs
          .filter((job) => typeof job.id === "string" && typeof job.name === "string")
          .map((job) => [job.id, job.name]),
      );
      const page = await readCronRunLogEntriesPageAll({
        storePath: context.cronStorePath,
        limit: p.limit,
        offset: p.offset,
        statuses: p.statuses,
        status: p.status,
        deliveryStatuses: p.deliveryStatuses,
        deliveryStatus: p.deliveryStatus,
        query: p.query,
        sortDir: p.sortDir,
        jobNameById,
        jobIds: projectJobIds,
      });
      respond(true, page, undefined);
      return;
    }
    if (projectJobIds && !projectJobIds.has(jobId as string)) {
      respond(
        true,
        {
          entries: [],
          total: 0,
          offset: 0,
          limit: p.limit ?? 50,
          hasMore: false,
          nextOffset: null,
        },
        undefined,
      );
      return;
    }
    let logPath: string;
    try {
      logPath = resolveCronRunLogPath({
        storePath: context.cronStorePath,
        jobId: jobId as string,
      });
    } catch {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid cron.runs params: invalid id"));
      return;
    }
    const page = await readCronRunLogEntriesPage(logPath, {
      limit: p.limit,
      offset: p.offset,
      jobId: jobId as string,
      statuses: p.statuses,
      status: p.status,
      deliveryStatuses: p.deliveryStatuses,
      deliveryStatus: p.deliveryStatus,
      query: p.query,
      sortDir: p.sortDir,
    });
    respond(true, page, undefined);
  },
};
