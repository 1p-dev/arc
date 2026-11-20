import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { isAppPlace, readAppRef, readProjectId } from "./placements.js";
import type { AppsService } from "./service.js";
import { APP_PLACES, type AppRef } from "./types.js";

/**
 * The operator's pages' half of Arc apps (private-repo/1p/plans/panels/ phase 4, part 1):
 *
 * - `apps.list { projectIds? }`, `apps.get { ref }` and `apps.placements`, READ.
 * - `apps.add { projectId, name, files }`, `apps.copy { from, projectId, name? }`, `apps.remove { ref, confirm? }`,
 *   `apps.place { ref, place, position?, replaces? }` and `apps.unplace { ref, place? }`, WRITE.
 *
 * A refusal is an answer, `{ ok: false, code, message }`, so the page can say what went wrong; only malformed
 * parameters are a request error. Every write that changes something emits `apps.changed`.
 */

export const APPS_LIST_METHOD = "apps.list";
export const APPS_GET_METHOD = "apps.get";
export const APPS_PLACEMENTS_METHOD = "apps.placements";
export const APPS_ADD_METHOD = "apps.add";
export const APPS_COPY_METHOD = "apps.copy";
export const APPS_REMOVE_METHOD = "apps.remove";
export const APPS_PLACE_METHOD = "apps.place";
export const APPS_UNPLACE_METHOD = "apps.unplace";

export const APPS_READ_METHODS = [APPS_LIST_METHOD, APPS_GET_METHOD, APPS_PLACEMENTS_METHOD] as const;
export const APPS_WRITE_METHODS = [
  APPS_ADD_METHOD,
  APPS_COPY_METHOD,
  APPS_REMOVE_METHOD,
  APPS_PLACE_METHOD,
  APPS_UNPLACE_METHOD,
] as const;

class BadParams extends Error {}

function ref(value: unknown, field = "ref"): AppRef {
  const parsed = readAppRef(value);
  if (!parsed) {
    throw new BadParams(`${field} must be { source: "arc", name } or { source: "project", projectId, name }`);
  }
  return parsed;
}

function projectId(value: unknown): string {
  const parsed = readProjectId(value);
  if (!parsed) {
    throw new BadParams("projectId must be a project id");
  }
  return parsed;
}

function projectIds(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 50) {
    throw new BadParams("projectIds must be a list of at most 50 project ids");
  }
  return value.map(projectId);
}

export function createAppsHandlers(params: { service: () => AppsService }): GatewayRequestHandlers {
  const handle =
    (run: (p: Record<string, unknown>, service: AppsService) => Promise<unknown>): GatewayRequestHandlers[string] =>
    async ({ params: raw, respond }) => {
      const p = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      try {
        respond(true, await run(p, params.service()));
      } catch (error) {
        const bad = error instanceof BadParams;
        respond(
          false,
          undefined,
          errorShape(
            bad ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    };

  return {
    [APPS_LIST_METHOD]: handle(async (p, service) => ({ apps: await service.list({ projectIds: projectIds(p.projectIds) }) })),
    [APPS_GET_METHOD]: handle(async (p, service) => {
      const app = await service.get(ref(p.ref));
      return app ? { ok: true, app } : { ok: false, code: "not_found", message: "There is no such app." };
    }),
    [APPS_PLACEMENTS_METHOD]: handle(async (_p, service) => ({ placements: await service.placements() })),
    [APPS_ADD_METHOD]: handle((p, service) =>
      service.add({ projectId: projectId(p.projectId), name: p.name, files: p.files }),
    ),
    [APPS_COPY_METHOD]: handle((p, service) =>
      service.copy({
        from: ref(p.from, "from"),
        projectId: projectId(p.projectId),
        ...(p.name !== undefined ? { name: p.name } : {}),
      }),
    ),
    [APPS_REMOVE_METHOD]: handle((p, service) => service.remove({ ref: ref(p.ref), confirm: p.confirm === true })),
    [APPS_PLACE_METHOD]: handle((p, service) => {
      const place = p.place;
      if (!isAppPlace(place)) {
        throw new BadParams(`place must be one of ${APP_PLACES.join(", ")}`);
      }
      const position = p.position;
      if (position !== undefined && !(typeof position === "number" && Number.isInteger(position) && position >= 0)) {
        throw new BadParams("position must be a whole number from 0");
      }
      return service.place({
        ref: ref(p.ref),
        place,
        ...(typeof position === "number" ? { position } : {}),
        ...(p.replaces !== undefined ? { replaces: ref(p.replaces, "replaces") } : {}),
      });
    }),
    [APPS_UNPLACE_METHOD]: handle((p, service) => {
      const place = p.place;
      if (place !== undefined && !isAppPlace(place)) {
        throw new BadParams(`place must be one of ${APP_PLACES.join(", ")}`);
      }
      return service.unplace({ ref: ref(p.ref), ...(isAppPlace(place) ? { place } : {}) });
    }),
  };
}
