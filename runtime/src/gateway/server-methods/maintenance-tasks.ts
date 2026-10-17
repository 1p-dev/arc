import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import {
  buildMaintenanceTasksList,
  describeMaintenanceTaskRefusal,
  MAINTENANCE_TASKS_LIST_METHOD,
  MAINTENANCE_TASKS_PAUSE_METHOD,
  MAINTENANCE_TASKS_RESUME_METHOD,
  MAINTENANCE_TASKS_RUN_NOW_METHOD,
  MAINTENANCE_TASKS_UNAVAILABLE_REASON,
  type MaintenanceTaskControlResult,
  type MaintenanceTasksControl,
} from "../maintenance-tasks.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandler, GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

/**
 * `maintenance.tasks.*` (#69): the gateway's maintenance tasks for Admin >
 * Installation > Background Tasks. `list` is a READ; `pause`, `resume` and
 * `runNow` change what the runtime does in the background, so they are ADMIN.
 *
 * The handlers know only the contract in `../maintenance-tasks.ts`, taken from
 * the request context, where `server.impl.ts` puts the gateway scheduler's
 * `tasks`. A context without it (a gateway started without maintenance, as the
 * minimal test gateway is) answers every call with UNAVAILABLE and the reason `maintenance_tasks_unavailable`, which
 * the page shows as "not available" rather than as a fault.
 */

type ControlAction = "pause" | "resume" | "runNow";

// Task names name the work in kebab case (`channel-provider-reconcile`). The
// pattern is looser than that and still keeps anything that could break a log
// line, or a pasted blob, from reaching one.
const TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

function respondUnavailable(respond: GatewayRequestHandlerOptions["respond"]): void {
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.UNAVAILABLE,
      "Background tasks are not available here: the runtime's maintenance scheduler is not reporting its tasks.",
      { details: { reason: MAINTENANCE_TASKS_UNAVAILABLE_REASON } },
    ),
  );
}

function readTaskName(params: Record<string, unknown>): string | null {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  return TASK_NAME_PATTERN.test(name) ? name : null;
}

function controlHandler(method: string, action: ControlAction): GatewayRequestHandler {
  return ({ params, respond, context, client }) => {
    const control: MaintenanceTasksControl | undefined = context.maintenanceTasks;
    if (!control) {
      respondUnavailable(respond);
      return;
    }
    const name = readTaskName(params);
    if (!name) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `${method} needs \`name\`: the task's name as ${MAINTENANCE_TASKS_LIST_METHOD} reports it.`,
          { details: { reason: "invalid_name", nextAction: MAINTENANCE_TASKS_LIST_METHOD } },
        ),
      );
      return;
    }
    const result: MaintenanceTaskControlResult = control[action](name);
    // Who did it, as config.patch and update.run log it: a tenant's log keeps no
    // connect line to tie a connection id to a device or an address.
    const actor = formatControlPlaneActor(resolveControlPlaneActor(client ?? null));
    if (result.ok) {
      context.logGateway.info(`evt=maintenance_task_control action=${action} name=${name} outcome=ok ${actor}`);
      respond(true, { task: result.task }, undefined);
      return;
    }
    context.logGateway.info(
      `evt=maintenance_task_control action=${action} name=${name} outcome=refused reason=${result.refusal} ${actor}`,
    );
    const { message, nextAction } = describeMaintenanceTaskRefusal(result.refusal, name, result.task);
    respond(
      false,
      undefined,
      errorShape(
        result.refusal === "scheduler_stopped" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST,
        message,
        {
          details: { reason: result.refusal, name, nextAction, task: result.task },
        },
      ),
    );
  };
}

export const maintenanceTasksHandlers: GatewayRequestHandlers = {
  [MAINTENANCE_TASKS_LIST_METHOD]: ({ respond, context }) => {
    const control = context.maintenanceTasks;
    if (!control) {
      respondUnavailable(respond);
      return;
    }
    respond(true, buildMaintenanceTasksList(control.listTasks(), Date.now()), undefined);
  },
  [MAINTENANCE_TASKS_PAUSE_METHOD]: controlHandler(MAINTENANCE_TASKS_PAUSE_METHOD, "pause"),
  [MAINTENANCE_TASKS_RESUME_METHOD]: controlHandler(MAINTENANCE_TASKS_RESUME_METHOD, "resume"),
  [MAINTENANCE_TASKS_RUN_NOW_METHOD]: controlHandler(MAINTENANCE_TASKS_RUN_NOW_METHOD, "runNow"),
};
