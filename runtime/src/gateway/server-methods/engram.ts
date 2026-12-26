import { getEngramCoordinator } from "../../engram/coordinator.js";
import type { EngramCoordinatorSettings, EngramMemorySettings } from "../../engram/types.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

function fail(respond: RespondFn, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field}_required`);
  }
  return value.trim();
}

function optionalInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${field}_must_be_an_integer`);
  }
  return value;
}

type CoordinatorPatch = Partial<
  Pick<
    EngramCoordinatorSettings,
    | "enabled"
    | "operatorPaused"
    | "maxConcurrent"
    | "scanIntervalSeconds"
    | "minStartIntervalMinutes"
    | "pauseOnResourcePressure"
    | "pauseOnLowCapacity"
    | "capacityReservePercent"
  >
>;

function coordinatorPatch(value: unknown): CoordinatorPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("patch_required");
  }
  const raw = value as Record<string, unknown>;
  if (raw.healthCheckIntervalMinutes !== undefined || raw.healthReplyMinutes !== undefined) {
    throw new Error("engram_health_watchdog_is_fixed");
  }
  const patch: CoordinatorPatch = {};
  for (const key of ["enabled", "operatorPaused", "pauseOnResourcePressure", "pauseOnLowCapacity"] as const) {
    if (raw[key] === undefined) {
      continue;
    }
    if (typeof raw[key] !== "boolean") {
      throw new Error(`${key}_must_be_boolean`);
    }
    patch[key] = raw[key];
  }
  for (const key of [
    "maxConcurrent",
    "scanIntervalSeconds",
    "minStartIntervalMinutes",
    "capacityReservePercent",
  ] as const) {
    const number = optionalInteger(raw[key], key);
    if (number !== undefined) {
      patch[key] = number;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("patch_is_empty");
  }
  return patch;
}

function memoryPatch(
  value: unknown,
): Partial<Pick<EngramMemorySettings, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("patch_required");
  }
  const raw = value as Record<string, unknown>;
  const patch: Partial<Pick<EngramMemorySettings, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">> = {};
  if (raw.sleepEnabled !== undefined) {
    if (typeof raw.sleepEnabled !== "boolean") {
      throw new Error("sleepEnabled_must_be_boolean");
    }
    patch.sleepEnabled = raw.sleepEnabled;
  }
  for (const key of ["thresholdFiles", "thresholdMinutes"] as const) {
    const number = optionalInteger(raw[key], key);
    if (number !== undefined) {
      patch[key] = number;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("patch_is_empty");
  }
  return patch;
}

export const engramHandlers: GatewayRequestHandlers = {
  "engram.coordinator.status": async ({ params, respond }) => {
    try {
      respond(
        true,
        await getEngramCoordinator().snapshot({
          memoryLimit: optionalInteger(params.memoryLimit, "memoryLimit"),
          memoryOffset: optionalInteger(params.memoryOffset, "memoryOffset"),
        }),
      );
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.coordinator.settings.update": ({ params, respond }) => {
    try {
      respond(true, {
        settings: getEngramCoordinator().updateSettings(coordinatorPatch(params.patch)),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.coordinator.cooldown.clear": ({ respond }) => {
    try {
      respond(true, { settings: getEngramCoordinator().clearCooldown() });
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.coordinator.reenable": ({ respond }) => {
    try {
      respond(true, { settings: getEngramCoordinator().reenable() });
    } catch (error) {
      fail(respond, error);
    }
  },

  // Lifts one parked Memory Space early (#775). Admin, like the global clear.
  "engram.memory.cooldown.clear": ({ params, respond }) => {
    try {
      respond(true, { settings: getEngramCoordinator().resumeMemorySpace(text(params.slug, "slug")) });
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.memory.settings.update": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update Engram memory settings." });
      return;
    }
    try {
      respond(true, {
        settings: getEngramCoordinator().updateMemorySettings(text(params.slug, "slug"), memoryPatch(params.patch)),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.queue.list": ({ params, respond }) => {
    try {
      respond(
        true,
        getEngramCoordinator().listQueue({
          limit: optionalInteger(params.limit, "limit"),
          offset: optionalInteger(params.offset, "offset"),
        }),
      );
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.queue.cancel": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may cancel Engram queue items." });
      return;
    }
    try {
      const id = text(params.id, "id");
      const cancelled = getEngramCoordinator().cancelQueueItem(id);
      if (!cancelled) {
        throw new Error("engram_queued_item_not_found");
      }
      respond(true, { cancelled: true, id });
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.runs.list": ({ params, respond }) => {
    try {
      respond(
        true,
        getEngramCoordinator().listRuns({
          limit: optionalInteger(params.limit, "limit"),
          offset: optionalInteger(params.offset, "offset"),
          slug: typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : undefined,
        }),
      );
    } catch (error) {
      fail(respond, error);
    }
  },

  "engram.trigger": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may trigger Engram sleep." });
      return;
    }
    try {
      respond(true, await getEngramCoordinator().trigger(text(params.slug, "slug")));
    } catch (error) {
      fail(respond, error);
    }
  },
};
