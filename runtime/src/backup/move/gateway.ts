/**
 * The move's RPCs: on the old instance `backup.move.availability`, `.issue`,
 * `.revoke` and `.status`; on the new instance `backup.pull.start`,
 * `backup.pull.confirm` (the parts move only after it) and `backup.pull.status`. Registered by `registerBackupGatewayMethods`.
 *
 * Issuing a code and starting a pull ask for the password again (lane 4's
 * re-check, handed the handler's `client`, whose signed-in user becomes the
 * audit actor) and need `operator.admin` (`gateway/method-scopes.ts`); reading a
 * status or the availability is `operator.read`. A refusal answers with its
 * `MoveRefusal` as the error code, the part it is about in `details`, and a
 * sentence for a log; the UI and the `backup-move` skill word each code. A code
 * is returned exactly once, by `issue`, and is never logged or audited.
 */

import { textFromUnknown } from "../../shared/unknown-text.js";
import type {
  MoveIssueRequest,
  MoveRefusalDetail,
  PullConfirmRequest,
  PullConfirmResponse,
  PullStartRequest,
  ReauthProof,
} from "../full-contracts.js";
import { holdsAdmin } from "../gateway-paging.js";
import { verifySignedInAdminRestoreCaller, type BrowserRevealClient } from "../reauth.js";
import { backupMove } from "./consumer.js";
import { MoveSourceError } from "./errors.js";
import { MovePullError } from "./target.js";

type Respond = (ok: boolean, payload?: unknown, error?: { code: string; message: string; details?: unknown }) => void;

type MoveGatewayClient = BrowserRevealClient & {
  connect?: { scopes?: unknown; device?: { id?: string } | null; client?: { id?: unknown } | null } | null;
};

type MoveGatewayConnection = { principal?: { id?: string } };

type MoveGatewayApi = {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: Respond;
      connection?: MoveGatewayConnection;
      client?: MoveGatewayClient | null;
    }) => void | Promise<void>,
  ) => void;
};

export type MoveGatewayOptions = {
  actorOf?: (client: MoveGatewayClient | null | undefined, connection: MoveGatewayConnection | undefined) => string;
};

function refuse(respond: Respond, error: unknown): void {
  if (error instanceof MoveSourceError || error instanceof MovePullError) {
    const detail: MoveRefusalDetail | null = error.detail;
    const blockers = error instanceof MovePullError ? error.blockers : [];
    respond(false, undefined, {
      code: error.code,
      message: error.message,
      ...(detail || blockers.length > 0
        ? { details: { ...(detail ? { refusalDetail: detail } : {}), ...(blockers.length > 0 ? { blockers } : {}) } }
        : {}),
    });
    return;
  }
  respond(false, undefined, {
    code: "unavailable",
    message: error instanceof Error ? error.message : "The move could not be started.",
  });
}

export function registerBackupMoveGatewayMethods(api: MoveGatewayApi, options: MoveGatewayOptions = {}): void {
  api.registerGatewayMethod("backup.move.availability", ({ respond }) => {
    respond(true, backupMove().source.availability());
  });

  api.registerGatewayMethod("backup.move.issue", async ({ params, respond, client }) => {
    const request: MoveIssueRequest = {
      ...(typeof params?.exportId === "string" ? { exportId: params.exportId } : {}),
      ...(typeof params?.includeSecrets === "boolean" ? { includeSecrets: params.includeSecrets } : {}), // secret-scan-ok: a boolean flag name
      ...(typeof params?.passphrase === "string" ? { passphrase: params.passphrase } : {}),
      // As sent: `verifyReauthProof` reads and checks its shape, once.
      reauth: params?.reauth as ReauthProof,
    };
    try {
      respond(true, await backupMove().source.issue(request, client));
    } catch (error) {
      refuse(respond, error);
    }
  });

  // Host-CLI Vault-only move-code issue (`1p backup move-code <id>`, D-1207):
  // Accepts ONLY a verified direct loopback host-CLI operator connection with admin
  // scope, mints the 1-hour move code straight into the operator's Vault, and returns
  // ONLY the Vault reference and item title — never the code value over WS.
  api.registerGatewayMethod("backup.move.issueToVault", async ({ params, respond, client, connection }) => {
    if (!holdsAdmin(client) || client?.internal?.localHostOperator !== true) {
      respond(false, undefined, {
        code: "reauth_unavailable",
        message: "backup.move.issueToVault requires a local host CLI operator connection with admin scope.",
      });
      return;
    }
    const exportId = textFromUnknown(params?.exportId ?? "");
    const actor = options.actorOf ? options.actorOf(client, connection) : await backupMove().source.actorOf(client);
    const { hostIssueMoveCodeToVault } = await import("../agent-tools/export-run.js");
    const outcome = await hostIssueMoveCodeToVault({ actor, exportId });
    if (!outcome.ok) {
      respond(false, undefined, { code: outcome.code, message: outcome.message });
      return;
    }
    respond(true, {
      exportId: outcome.exportId,
      moveCode: outcome.moveCode,
    });
  });

  api.registerGatewayMethod("backup.move.revoke", async ({ params, respond, client }) => {
    try {
      const move = backupMove();
      await move.source.revoke(textFromUnknown(params?.exportId ?? ""), await move.source.actorOf(client));
      respond(true, { revoked: true });
    } catch (error) {
      refuse(respond, error);
    }
  });

  api.registerGatewayMethod("backup.move.status", async ({ params, respond }) => {
    const status = await backupMove().source.status(textFromUnknown(params?.exportId ?? ""));
    if (status) {
      respond(true, status);
    } else {
      respond(false, undefined, { code: "not_found", message: "There is no move code for that backup." });
    }
  });

  api.registerGatewayMethod("backup.pull.start", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const request: PullStartRequest = {
      code: typeof params?.code === "string" ? params.code : "",
      // As sent: `verifyReauthProof` reads and checks its shape, once.
      reauth: params?.reauth as ReauthProof,
    };
    try {
      respond(true, await backupMove().puller.start(request, client));
    } catch (error) {
      refuse(respond, error);
    }
  });

  api.registerGatewayMethod("backup.pull.confirm", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const request: PullConfirmRequest = { importId: textFromUnknown(params?.importId ?? "") };
    try {
      const confirmed: PullConfirmResponse = await backupMove().puller.confirm(request.importId);
      respond(true, confirmed);
    } catch (error) {
      refuse(respond, error);
    }
  });

  // Status of a backup pull import; handler enforces `operator.admin` and a signed-in administrator browser session.
  api.registerGatewayMethod("backup.pull.status", ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const status = backupMove().puller.status(textFromUnknown(params?.importId ?? ""));
    if (status) {
      respond(true, status);
    } else {
      respond(false, undefined, { code: "not_found", message: "There is no pull for that import." });
    }
  });
}
