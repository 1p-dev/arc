import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  jobTargetRefusal,
  makerStampAfterEdit,
  parentJobsAfterEdit,
  patchReshapesJob,
  readOnlyCronJobCheckAsync,
} from "../../agents/harness-permissions/index.js";
import { loadConfig } from "../../config/config.js";
import { checkCronDeliveryResolvable } from "../../cron/delivery-preflight.js";
import { normalizeCronJobCreate, normalizeCronJobPatch } from "../../cron/normalize.js";
import {
  readCronRunLogEntriesPage,
  readCronRunLogEntriesPageAll,
  resolveCronRunLogPath,
  type CronRunLogEntry,
} from "../../cron/run-log.js";
import { applyJobPatch, CronJobParamError } from "../../cron/service/jobs.js";
import { normalizeCronTimesSchedule } from "../../cron/times.js";
import type { CronJob, CronJobCreate, CronJobCreatedBy, CronJobPatch } from "../../cron/types.js";
import { validateScheduleTimestamp } from "../../cron/validate-timestamp.js";
import { writtenByAfterEdit, writtenByOnCreate } from "../../cron/written-by.js";
import { resolveOutsideWakeMode } from "../../infra/outside-wake-limit.js";
import { scheduledTaskIdsShownInProject } from "../../projects/scheduled-task-members.js";
import { sanitizeCronFailureAlertError } from "../../sessions/owner-failure-redaction.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient, normalizeGatewayClientName } from "../../utils/message-channel.js";
import { readCronDeliveryChat } from "../cron-chat-delivery.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { isPlatformCallerClient } from "../platform-caller.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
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
import { isInternalGatewayRuntimeCaller, isOperatorCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { cronEmptyPatchMessage, cronParamsErrorMessage } from "./cron-param-errors.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * A refusal about the parameters the caller sent, answered like the createdBy
 * refusal beside it: INVALID_REQUEST and one clean sentence.
 *
 * Left to the generic request wrapper such a refusal became
 * `errorCode=UNAVAILABLE errorMessage=Error: cron: schedule expression ...` --
 * the wrong class for a typo in a day of month, with the `Error: ` prefix of a
 * stringified exception glued to the front, and a `request handler failed`
 * ERROR in the log beside it (0.3.206 integration-4, abnormality 2). Catching
 * only the schedule error fixed one refusal and left every sibling on the old
 * path: integration-5 read the same two faults back on a webhook `delivery.to`
 * that is not a URL (abnormality 1). The catch is therefore the family --
 * `CronJobParamError` -- and not one member of it.
 *
 * A real fault is still a fault: anything else rethrows to the generic wrapper,
 * so a store failure is not relabelled as bad input. Returns true when it has
 * answered.
 */
function respondIfCronParamRefusal(err: unknown, respond: RespondFn): boolean {
  if (!(err instanceof CronJobParamError)) {
    return false;
  }
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, err.message));
  return true;
}

async function readOnlyCronJobRefusal(
  cfg: ReturnType<typeof loadConfig>,
  job: Pick<CronJobCreate, "agentId" | "payload" | "sessionKey" | "sessionTarget">,
): Promise<string | undefined> {
  const check = await readOnlyCronJobCheckAsync({
    primaryAgentId: job.agentId?.trim() || resolveDefaultAgentId(cfg),
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
    payloadKind: job.payload.kind,
  });
  return check.allowed ? undefined : check.error;
}

/**
 * A `times` schedule refused in one sentence that names the fix, ahead of the
 * schema. ajv reports every branch of the schedule union side by side, so one
 * bad time of day came back as complaints about the `at`, `every` and `cron`
 * shapes the caller never meant. The rules are the service's own
 * (`cron/times.ts`), so this cannot refuse what the service would accept.
 */
function timesScheduleRefusal(method: string, schedule: unknown): string | undefined {
  if (!schedule || typeof schedule !== "object" || (schedule as { kind?: unknown }).kind !== "times") {
    return undefined;
  }
  const normalized = normalizeCronTimesSchedule(schedule as Record<string, unknown>);
  return normalized.ok ? undefined : `invalid ${method} params: ${normalized.message}`;
}

/**
 * The channel identity of the connection that asked for this job.
 *
 * `createdBy` is the first rung of the owner ladder a scheduled run climbs
 * (`cron/isolated-agent/elevation.ts`), and a dashboard chat's session key names
 * no person -- so a task created from the dashboard has no owner at all unless
 * the creating identity is stamped on it. The in-process cron tool stamps it
 * from the turn it is running inside (`agents/tools/cron-tool.ts`), but a job
 * created over the RPC had nobody to do that: the 0.3.206 integration-2 probe on
 * mai created one through `cron.add` and its run logged
 * `elevation unresolved (no owner identity on the job)` (finding 6).
 *
 * So the gateway stamps it from the identity it already holds, the connection's
 * own client info. Only a chat client carries one: a browser dashboard or the
 * Control UI, both `webchat` identities named by their client id. A CLI, backend
 * or node connection -- the cron tool's own `gateway-client` among them -- has no
 * channel identity to stamp, and its call is left exactly as it was.
 */
function resolveCronCreatedByFromClient(client: GatewayClient | null | undefined): CronJobCreatedBy | undefined {
  const info = client?.connect?.client;
  if (!isChatUiClient(info)) {
    return undefined;
  }
  // The canonical spelling, so a browser tab built before a client rename
  // stamps the same identity as one built after it. An id the canon does not
  // know cannot be folded and is not an identity to stamp.
  const senderId = normalizeGatewayClientName(info?.id);
  if (!senderId) {
    return undefined;
  }
  return { provider: INTERNAL_MESSAGE_CHANNEL, senderId };
}

/**
 * May this connection speak for an identity that is not its own?
 *
 * Exactly one caller legitimately can: the in-process cron tool, which stamps
 * the channel identity of the turn it is running inside -- a Telegram sender, a
 * WhatsApp number -- and reaches the gateway over its own loopback socket as a
 * backend client. No connection carries that identity, so the gateway cannot
 * check the value; it checks the CALLER instead. `internal.allowCronCreatedBy`
 * is server-issued and unreachable from connect params: the handshake sets it
 * only for a connection bound to the canonical gateway device identity, with no
 * browser origin, announcing itself as the runtime's own backend client
 * (`server/ws-connection/message-handler.ts`).
 *
 * Every other identity-less connection -- the `cli` client behind
 * `1p gateway call`, any backend client holding only the shared token -- gets
 * its wire `createdBy` refused. Before this check the gate was
 * `if (clientIdentity)`, so those callers had their wire value stored unchecked
 * and the elevation ladder later resolved `allowFrom` against an identity the
 * caller had minted for itself (0.3.206 tenant-1a2b3c4e shakedown, abnormality 1).
 */
function clientMayVouchForCronCreatedBy(client: GatewayClient | null | undefined): boolean {
  return client?.internal?.allowCronCreatedBy === true;
}

/**
 * Is the identity on the wire the one this connection actually has? Provenance
 * a caller may write for itself is not provenance, and this field decides what a
 * scheduled run is allowed to do, so the wire value is accepted only when it
 * restates the connection's own identity -- including its account, because an
 * `accountId` the gateway cannot see is not part of the identity it verified.
 */
function cronCreatedByMatchesClient(supplied: CronJobCreatedBy, identity: CronJobCreatedBy): boolean {
  const provider = supplied.provider?.trim().toLowerCase();
  const senderId = normalizeGatewayClientName(supplied.senderId) ?? supplied.senderId?.trim();
  return provider === identity.provider && senderId === identity.senderId && !supplied.accountId?.trim();
}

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

function redactCronJobForNonOwner(job: CronJob): CronJob {
  const lastError = job.state?.lastError;
  if (typeof lastError !== "string") {
    return job;
  }
  const safeError = sanitizeCronFailureAlertError(lastError);
  if (safeError === lastError) {
    return job;
  }
  return { ...job, state: { ...job.state, lastError: safeError } };
}

function redactCronRunEntryForNonOwner(entry: CronRunLogEntry): CronRunLogEntry {
  if (typeof entry.error !== "string") {
    return entry;
  }
  const safeError = sanitizeCronFailureAlertError(entry.error);
  if (safeError === entry.error) {
    return entry;
  }
  return { ...entry, error: safeError };
}

export const cronHandlers: GatewayRequestHandlers = {
  wake: ({ params, respond, context, client }) => {
    const isSoftwareCaller = isPlatformCallerClient(client);
    if (client && !isSoftwareCaller && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "wake requires an owner connection or internal runtime caller"),
      );
      return;
    }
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
    const softwareActor = client?.internal?.platformCaller?.actor;
    const effectiveMode = isSoftwareCaller
      ? resolveOutsideWakeMode({
          callerKey: softwareActor ? `software:${softwareActor}` : "",
          requestedMode: p.mode,
        })
      : p.mode;
    const result = context.cron.wake({
      mode: effectiveMode,
      text: p.text,
      ...(isSoftwareCaller ? { origin: "api" as const } : {}),
    });
    respond(true, result, undefined);
  },
  "cron.list": async ({ params, respond, context, client }) => {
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
      projectJobIds = scheduledTaskIdsShownInProject(
        p.projectId,
        allJobs.map((job) => job.id),
      );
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
    const responsePage = isOwnerVisibilityClient(client)
      ? page
      : { ...page, jobs: page.jobs.map(redactCronJobForNonOwner) };
    respond(true, responsePage, undefined);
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
  "cron.add": async ({ params, respond, context, client }) => {
    const sessionKey =
      typeof (params as { sessionKey?: unknown } | null)?.sessionKey === "string"
        ? (params as { sessionKey: string }).sessionKey
        : undefined;
    const normalized =
      normalizeCronJobCreate(params, {
        sessionContext: { sessionKey },
      }) ?? params;
    const addTimesRefusal = timesScheduleRefusal("cron.add", (normalized as { schedule?: unknown }).schedule);
    if (addTimesRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, addTimesRefusal));
      return;
    }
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
    // Provenance is the gateway's to write. A dashboard connection has an
    // identity; a wire value is then accepted only as a restatement of it, and
    // refused by name otherwise. A connection with no identity has nothing to
    // restate, so its wire value is refused outright -- unless it is the
    // runtime's own backend connection, which is vouching for a turn identity
    // the gateway cannot see.
    const clientIdentity = resolveCronCreatedByFromClient(client);
    if (clientIdentity) {
      const supplied = jobCreate.createdBy;
      if (supplied && !cronCreatedByMatchesClient(supplied, clientIdentity)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid cron.add params: createdBy does not match this connection's identity ` +
              `(provider=${clientIdentity.provider}, senderId=${clientIdentity.senderId}). ` +
              `Omit createdBy and the gateway stamps it.`,
          ),
        );
        return;
      }
      jobCreate.createdBy = clientIdentity;
    } else if (jobCreate.createdBy && !clientMayVouchForCronCreatedBy(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid cron.add params: createdBy is stamped by the gateway from the connection's identity; ` +
            `this connection has none. Omit createdBy and the job is created without an owner.`,
        ),
      );
      return;
    }
    // The session that made it is the runtime's own tools' to state, from the
    // session calling them (`agents/harness-permissions/job-maker.ts`); no other connection may name one.
    if (jobCreate.makerSessionKey !== undefined && !clientMayVouchForCronCreatedBy(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid cron.add params: makerSessionKey is stamped by the runtime from the session making the job; omit it.",
        ),
      );
      return;
    }
    // So is the lineage of the turn that made it, and its makers (`cron/scheduled-lineage.ts`).
    if (
      (jobCreate.parentJobs !== undefined || jobCreate.parentJobMakers !== undefined) &&
      !clientMayVouchForCronCreatedBy(client)
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid cron.add params: parentJobs and parentJobMakers are stamped by the runtime from the turn making the job; omit them.",
        ),
      );
      return;
    }
    // The origin a callback's turn carries is stated by the runtime's own
    // tools, from the turn that set it; no other connection may state one.
    // A job the operator makes in the dashboard's own scheduler, or with
    // `1p cron add` (which needs the operator's own gateway token), is the
    // operator's: its runs act as the operator's turn.
    const connection = client?.connect?.client;
    const operatorsOwnScheduler =
      isChatUiClient(connection) ||
      connection?.id === GATEWAY_CLIENT_IDS.CLI ||
      connection?.mode === GATEWAY_CLIENT_MODES.CLI;
    if (jobCreate.payload.origin === undefined && operatorsOwnScheduler) {
      jobCreate.payload = { ...jobCreate.payload, origin: "operator" };
    } else if (jobCreate.payload.origin !== undefined && !clientMayVouchForCronCreatedBy(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid cron.add params: payload.origin is stated by the runtime; omit it.",
        ),
      );
      return;
    }
    if (jobCreate.payload.ownerAuthorityWithheld !== undefined && !clientMayVouchForCronCreatedBy(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid cron.add params: payload.ownerAuthorityWithheld is stated by the runtime; omit it.",
        ),
      );
      return;
    }
    // A job is bound only to the chat that makes it, a timer's callback included (the review of lane G, H1 and N1).
    const addTargetRefusal = jobTargetRefusal({
      job: jobCreate,
      operatorCaller: isOperatorCaller(client),
      makerSessionKey: jobCreate.makerSessionKey,
    });
    if (addTargetRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, addTargetRefusal));
      return;
    }
    // Who wrote its words, from the caller alone: the operator's own connection, never an agent's tool or a
    // harness. The schema has no such param, so nothing on the wire can state it (`cron/written-by.ts`).
    const writtenBy = writtenByOnCreate(isOperatorCaller(client));
    if (writtenBy) {
      jobCreate.writtenBy = writtenBy;
    } else {
      delete jobCreate.writtenBy;
    }
    const timestampValidation = validateScheduleTimestamp(jobCreate.schedule);
    if (!timestampValidation.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, timestampValidation.message));
      return;
    }
    // Refuse a task that cannot reach the destination it named, while the
    // person who asked for it is still here to hear why (#482). A task that
    // named none is created: it delivers to its own conversation when that can
    // receive a delivery, posts back into the person's web chat it was made in,
    // and otherwise keeps its answers in its run history.
    const cfg = loadConfig();
    const readOnlyRefusal = await readOnlyCronJobRefusal(cfg, jobCreate);
    if (readOnlyRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, readOnlyRefusal));
      return;
    }
    const deliveryPreflight = await checkCronDeliveryResolvable({
      cfg,
      agentId: jobCreate.agentId?.trim() || resolveDefaultAgentId(cfg),
      job: jobCreate,
      readChat: readCronDeliveryChat,
    });
    if (!deliveryPreflight.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deliveryPreflight.reason));
      return;
    }
    if (deliveryPreflight.delivery) {
      jobCreate.delivery = deliveryPreflight.delivery;
    }
    let job: CronJob;
    try {
      job = await context.cron.add(jobCreate);
    } catch (err) {
      if (respondIfCronParamRefusal(err, respond)) {
        return;
      }
      throw err;
    }
    // The jobId rides the MESSAGE, not only the structured field: the operator
    // log renders the message alone, so three `cron: job created` lines about
    // three different jobs were indistinguishable from three about one. That is
    // how the v0.3.193 shakedown read a run's adds and updates as a single
    // mislabelled action (N10, which does not otherwise reproduce).
    context.logGateway.info(`cron: job created ${job.id}`, {
      jobId: job.id,
      schedule: jobCreate.schedule,
    });
    respond(true, job, undefined);
  },
  "cron.update": async ({ params, respond, context, client }) => {
    const normalizedPatch = normalizeCronJobPatch((params as { patch?: unknown } | null)?.patch);
    const candidate =
      normalizedPatch && typeof params === "object" && params !== null ? { ...params, patch: normalizedPatch } : params;
    const updateTimesRefusal = timesScheduleRefusal("cron.update", normalizedPatch?.schedule);
    if (updateTimesRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, updateTimesRefusal));
      return;
    }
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
      makerSessionKey?: string;
      parentJobs?: string[];
      parentJobMakers?: ScheduledJobMakers;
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
    // shakedown, N3). `1p cron edit <id>` with no flags landed here too.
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
    // otherwise the rule holds only for tasks nobody ever edits (#482/#532).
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
          readChat: readCronDeliveryChat,
        });
        if (!deliveryPreflight.ok) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, deliveryPreflight.reason));
          return;
        }
        if (deliveryPreflight.delivery) {
          patch.delivery = deliveryPreflight.delivery;
        }
      }
    }
    // Who reshaped it: the session the runtime's own tool names, never any other connection's word
    // (`agents/harness-permissions/job-maker.ts`). An edit that reshapes the job is checked as the job it makes: it
    // stays bound only to the chat of whoever now made it, and a job that changes kind takes no origin but the
    // operator's own edit's. An edit that reshapes nothing keeps the maker (the review of lane G, N4, accepted).
    const operatorCaller = isOperatorCaller(client);
    // Who wrote its words, as the edit leaves it (applied below; `cron/written-by.ts`).
    const writtenStamp = writtenByAfterEdit({ operatorCaller, patch });
    if (
      (p.makerSessionKey !== undefined || p.parentJobs !== undefined || p.parentJobMakers !== undefined) &&
      !clientMayVouchForCronCreatedBy(client)
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid cron.update params: makerSessionKey, parentJobs and parentJobMakers are stamped by the runtime from the turn making the change; omit them.",
        ),
      );
      return;
    }
    if (patchReshapesJob(patch)) {
      const current = (await context.cron.list({ includeDisabled: true })).find((entry) => entry.id === jobId);
      const makerStamp = makerStampAfterEdit({
        operatorCaller,
        editorSessionKey: p.makerSessionKey,
        patch,
      });
      if (makerStamp !== "keep") {
        patch.makerSessionKey = makerStamp === "clear" ? undefined : makerStamp.set;
      }
      const lineage = parentJobsAfterEdit({
        operatorCaller,
        operatorSavedWords: typeof writtenStamp === "object",
        editorJobs: { scheduledJobs: p.parentJobs, scheduledJobMakers: p.parentJobMakers },
        currentParents: {
          scheduledJobs: current?.parentJobs,
          scheduledJobMakers: current?.parentJobMakers,
        },
        patch,
      });
      if (lineage !== "keep") {
        // The parents and their stamps go together (`cron/scheduled-lineage.ts`, `normalizeParentLineage`).
        patch.parentJobs = lineage === "clear" ? undefined : lineage.set.parentJobs;
        patch.parentJobMakers = lineage === "clear" ? undefined : lineage.set.parentJobMakers;
      }
      if (operatorCaller && current && patch.payload && patch.payload.kind !== current.payload.kind) {
        patch.kindChangeOrigin = "operator";
      }
      const merged = current ? mergeJobPatchForPreflight(current, patch) : undefined;
      const targetRefusal = merged
        ? jobTargetRefusal({ job: merged, operatorCaller, makerSessionKey: merged.makerSessionKey })
        : undefined;
      if (targetRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, targetRefusal));
        return;
      }
      const readOnlyRefusal = merged ? await readOnlyCronJobRefusal(loadConfig(), merged) : undefined;
      if (readOnlyRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, readOnlyRefusal));
        return;
      }
    }
    // Anyone but the operator's own connection editing a job clears who wrote its words; the operator's own
    // save of its message makes them theirs (`cron/written-by.ts`). Never from the wire: the schema has no such param.
    const stamp = writtenStamp;
    if (stamp === "keep") {
      delete patch.writtenBy;
    } else {
      patch.writtenBy = stamp === "clear" ? undefined : stamp.set;
    }
    let job: CronJob;
    try {
      job = await context.cron.update(jobId, patch);
    } catch (err) {
      if (respondIfCronParamRefusal(err, respond)) {
        return;
      }
      throw err;
    }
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
  "cron.runs": async ({ params, respond, context, client }) => {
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
      projectJobIds = scheduledTaskIdsShownInProject(
        p.projectId,
        allJobs.map((job) => job.id),
      );
    }
    const ownerVisibility = isOwnerVisibilityClient(client);
    const transformErrorForQuery = ownerVisibility
      ? undefined
      : (error: string | undefined) => (typeof error === "string" ? sanitizeCronFailureAlertError(error) : "");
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
        transformErrorForQuery,
        sortDir: p.sortDir,
        jobNameById,
        jobIds: projectJobIds,
      });
      const responsePage = ownerVisibility
        ? page
        : { ...page, entries: page.entries.map(redactCronRunEntryForNonOwner) };
      respond(true, responsePage, undefined);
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
      transformErrorForQuery,
      sortDir: p.sortDir,
    });
    const responsePage = ownerVisibility ? page : { ...page, entries: page.entries.map(redactCronRunEntryForNonOwner) };
    respond(true, responsePage, undefined);
  },
};
