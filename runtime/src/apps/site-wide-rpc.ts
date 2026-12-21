/**
 * `apps.siteWide.confirm`: records the operator's one-time whole-site confirmation for an app (`apps.siteWide` in
 * `ui.prefs`, `site-wide-confirm.ts`).
 *
 * Operator-only from a paired device: refuses agents, loopback tool clients, software platform callers, local runtime
 * capabilities, and every Arc app connection (also refused to every app in `apps/permissions/method-fence.ts`). An
 * owner agent asking for whole-site confirmation raises the operator's approval card via `askOperatorForAppSiteWide`
 * (`agents/tools/apps-site-wide-card.ts`) and never calls this RPC to self-confirm.
 */

import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { APPS_METHOD_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "./apps-log.js";
import { appConnectionOf } from "./permissions/index.js";
import { readAppRef } from "./placements.js";
import { recordAppSiteWideConfirm, type AppSiteWideConfirm } from "./site-wide-confirm.js";
import { appRefKey, type AppEntry, type AppRef } from "./types.js";

export const APPS_SITE_WIDE_CONFIRM_METHOD = "apps.siteWide.confirm";

export type AppSiteWideRpcDeps = {
  getApp: (ref: AppRef) => Promise<AppEntry | null>;
  recordConfirm?: (input: { ref: AppRef; deviceId: string }) => AppSiteWideConfirm;
  log?: AppsLog;
};

export function createAppSiteWideHandlers(deps: AppSiteWideRpcDeps): GatewayRequestHandlers {
  const log = deps.log ?? appsLog();
  const recordConfirm =
    deps.recordConfirm ?? ((input: { ref: AppRef; deviceId: string }) => recordAppSiteWideConfirm(input, { log }));

  return {
    [APPS_SITE_WIDE_CONFIRM_METHOD]: async ({ params, respond, client }) => {
      const deviceId = client?.connect?.device?.id;
      if (!isOwnerOperatorCaller(client) || !deviceId || appConnectionOf(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `only the owner's own paired connection confirms whole-site apps (${APPS_SITE_WIDE_CONFIRM_METHOD})`,
            {
              details: { reason: "operator_only" },
            },
          ),
        );
        return;
      }
      const rawRef =
        params && typeof params === "object" && "ref" in params ? (params as { ref?: unknown }).ref : params;
      const ref = readAppRef(rawRef);
      if (!ref) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `${APPS_SITE_WIDE_CONFIRM_METHOD} needs { ref: { source: "arc", name } | { source: "project", projectId, name } }`,
          ),
        );
        return;
      }
      try {
        const entry = await deps.getApp(ref);
        if (!entry) {
          respond(true, { ok: false, code: "not_found", message: `There is no app ${appRefKey(ref)}.` });
          return;
        }
        if (!entry.ok) {
          respond(true, {
            ok: false,
            code: "invalid_app",
            message: `The app does not read: ${entry.problems.join("; ")}`,
          });
          return;
        }
        const confirm = recordConfirm({ ref, deviceId });
        respond(true, { ok: true, confirm });
      } catch (error) {
        const cause = safeErrorCode(error);
        log.error({ evt: APPS_METHOD_FAILED_EVT, method: APPS_SITE_WIDE_CONFIRM_METHOD, cause });
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `The apps service could not finish ${APPS_SITE_WIDE_CONFIRM_METHOD} (${cause}). The runtime log has the line.`,
          ),
        );
      }
    },
  };
}
