/**
 * The operator's side of a permission request (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): what is waiting, and the card's
 * Approve and Deny. Admin-scoped (`method-scopes.ts`), like
 * `exec.approvals.set`: an approval changes permissions, and no agent tool
 * reaches these methods. The lifecycle is `permission-requests/registry.ts`.
 */

import { appResolverName } from "../../apps/permissions/index.js";
import type { PermissionRequestStatus } from "../../canon/permission-requests.js";
import {
  listPermissionRequests,
  PERMISSION_REQUEST_STALE,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const STATUSES = new Set<PermissionRequestStatus>(["pending", "approved", "denied", "expired"]);

export function createPermissionRequestHandlers(): GatewayRequestHandlers {
  return {
    "permission.request.list": ({ params, respond }) => {
      const status = (params as { status?: unknown } | undefined)?.status;
      respond(true, {
        requests: listPermissionRequests(
          typeof status === "string" && STATUSES.has(status as PermissionRequestStatus)
            ? { status: status as PermissionRequestStatus }
            : {},
        ),
      });
    },
    "permission.request.resolve": async ({ params, respond, client }) => {
      const p = (params ?? {}) as { id?: unknown; decision?: unknown };
      const id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id || (p.decision !== "approve" && p.decision !== "deny")) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, 'permission.request.resolve takes an id and "approve" or "deny"'),
        );
        return;
      }
      // An app's approval is marked with the app it came from (`appResolverName`).
      const resolvedBy =
        appResolverName(client) ?? client?.connect?.client?.displayName ?? client?.connect?.client?.id ?? "operator";
      const result = await resolvePermissionRequest({
        id,
        decision: p.decision,
        resolvedBy,
        resolvedAsOperator: isOperatorChatConnection(client),
      });
      if (!result.ok) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            result.reason,
            result.stale ? { details: { reason: PERMISSION_REQUEST_STALE, what: result.stale } } : undefined,
          ),
        );
        return;
      }
      respond(true, { request: result.record });
    },
  };
}
