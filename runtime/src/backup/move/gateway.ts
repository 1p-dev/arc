/**
 * The move's RPCs: on the old instance `backup.move.availability`, `.issue`,
 * `.revoke` and `.status`; on the new instance `backup.pull.start` and
 * `backup.pull.status`. Registered by `registerBackupGatewayMethods`.
 *
 * Issuing a code and starting a pull ask for the password again (lane 4's
 * re-check) and need `operator.admin` (`gateway/method-scopes.ts`); reading a
 * status or the availability is `operator.read`. A refusal answers with its
 * `MoveRefusal` as the error code, the part it is about in `details`, and a
 * sentence for a log; the UI and the `backup-move` skill word each code. A code
 * is returned exactly once, by `issue`, and is never logged or audited.
 */

import { textFromUnknown } from "../../shared/unknown-text.js";
import type { MoveIssueRequest, MoveRefusalDetail, PullStartRequest, ReauthProof } from "../full-contracts.js";
import { backupMove } from "./consumer.js";
import { MoveSourceError } from "./source.js";
import { MovePullError } from "./target.js";

type Respond = (ok: boolean, payload?: unknown, error?: { code: string; message: string; details?: unknown }) => void;

type MoveGatewayApi = {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: Respond;
      client?: unknown;
      connection?: { principal?: { id?: string } };
    }) => void | Promise<void>,
  ) => void;
};

function refuse(respond: Respond, error: unknown): void {
  if (error instanceof MoveSourceError || error instanceof MovePullError) {
    const detail: MoveRefusalDetail | null = error.detail;
    respond(false, undefined, {
      code: error.code,
      message: error.message,
      ...(detail ? { details: { refusalDetail: detail } } : {}),
    });
    return;
  }
  respond(false, undefined, {
    code: "unavailable",
    message: error instanceof Error ? error.message : "The move could not be started.",
  });
}

function reauthFrom(value: unknown): ReauthProof {
  const password = (value as { password?: unknown } | null)?.password;
  return { password: typeof password === "string" ? password : "" };
}

export function registerBackupMoveGatewayMethods(api: MoveGatewayApi): void {
  api.registerGatewayMethod("backup.move.availability", ({ respond }) => {
    respond(true, backupMove().source.availability());
  });

  api.registerGatewayMethod("backup.move.issue", async ({ params, respond, client, connection }) => {
    const request: MoveIssueRequest = {
      ...(typeof params?.exportId === "string" ? { exportId: params.exportId } : {}),
      ...(typeof params?.includeSecrets === "boolean" ? { includeSecrets: params.includeSecrets } : {}), // secret-scan-ok: a boolean flag name
      ...(typeof params?.passphrase === "string" ? { passphrase: params.passphrase } : {}),
      reauth: reauthFrom(params?.reauth),
    };
    try {
      respond(true, await backupMove().source.issue(request, connection?.principal?.id ?? "unknown", client));
    } catch (error) {
      refuse(respond, error);
    }
  });

  api.registerGatewayMethod("backup.move.revoke", async ({ params, respond, connection }) => {
    try {
      await backupMove().source.revoke(textFromUnknown(params?.exportId ?? ""), connection?.principal?.id ?? "unknown");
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

  api.registerGatewayMethod("backup.pull.start", async ({ params, respond, client, connection }) => {
    const request: PullStartRequest = {
      code: typeof params?.code === "string" ? params.code : "",
      reauth: reauthFrom(params?.reauth),
    };
    try {
      respond(true, await backupMove().puller.start(request, connection?.principal?.id ?? "unknown", client));
    } catch (error) {
      refuse(respond, error);
    }
  });

  api.registerGatewayMethod("backup.pull.status", ({ params, respond }) => {
    const status = backupMove().puller.status(textFromUnknown(params?.importId ?? ""));
    if (status) {
      respond(true, status);
    } else {
      respond(false, undefined, { code: "not_found", message: "There is no pull for that import." });
    }
  });
}
