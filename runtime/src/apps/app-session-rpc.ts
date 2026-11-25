/**
 * `apps.session.mint` and `apps.session.renew`: the operator's page opening an Arc app as its own client
 * (`app-credential.ts`).
 *
 * - `apps.session.mint { source: "arc" | "project", name, projectId? }` answers
 *   `{ ok: true, credential, instanceId, src, expiresAt }`: the credential the page connects the app with
 *   (`auth.appCredential`), the app's instance id, the frame's address `src` (`/__files__/app_<instanceId>/`) and when
 *   the credential ends unless renewed (epoch milliseconds). An app the registry does not hold answers
 *   `{ ok: false, code: "not_found" }`; one whose manifest or files fail, `{ ok: false, code: "invalid_app" }`.
 * - `apps.session.renew { credential }` answers `{ ok: true, expiresAt }` for a live credential this device minted,
 *   and `{ ok: false, code: "ended" }` otherwise; an app that has gone since ends its credential here.
 *
 * Both are WRITE, and both are the operator's own connection only (`isOperatorCaller`), from a paired device: an
 * agent's tool, the runtime's backend client, an app's own connection and a connection with no device are refused
 * (`operator_only`): `isOperatorCaller` answers no for an app, and the gate refuses an app both methods before this
 * (`apps/permissions/`). So every credential names the device that minted it, and only that device renews it.
 * Malformed parameters are a request error; a refusal about the app is an answer, as the other `apps.*` methods give
 * it.
 */

import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "../gateway/server-methods/types.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import { APP_SESSION_MINTED_EVT, APPS_METHOD_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "./apps-log.js";
import { readAppRef } from "./placements.js";
import { appRefKey, type AppEntry, type AppRef } from "./types.js";

export const APPS_SESSION_MINT_METHOD = "apps.session.mint";
export const APPS_SESSION_RENEW_METHOD = "apps.session.renew";
export const APPS_SESSION_METHODS = [APPS_SESSION_MINT_METHOD, APPS_SESSION_RENEW_METHOD] as const;
/** A no-op over an app's own connection: see its handler below. */
export const APPS_SESSION_CONTEXT_METHOD = "apps.session.context";

/** The frame's address for an instance: the file route serves the app's files under it (`app-serve.ts`). */
export function appFrameSrc(instanceId: string): string {
  return `/__files__/${instanceId}/`;
}

export type AppSessionDeps = {
  sessions?: () => AppCredentialStore;
  getApp: (ref: AppRef) => Promise<AppEntry | null>;
  log?: AppsLog;
};

type AppRefusal = { ok: false; code: "not_found" | "invalid_app" | "ended"; message: string };

const ENDED: AppRefusal = { ok: false, code: "ended", message: "This app's session has ended; open the app again." };

function operatorOnly(respond: RespondFn, method: string): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `only the operator's own page opens an app (${method})`, {
      details: { reason: "operator_only" },
    }),
  );
}

export function createAppSessionHandlers(deps: AppSessionDeps): GatewayRequestHandlers {
  const sessions = deps.sessions ?? getAppCredentialStore;
  const log = deps.log ?? appsLog();

  /** The app as the registry holds it now: a refusal answer, or the entry that reads. */
  async function readableApp(ref: AppRef): Promise<AppRefusal | Extract<AppEntry, { ok: true }>> {
    const entry = await deps.getApp(ref);
    if (!entry) {
      return { ok: false, code: "not_found", message: `There is no app ${appRefKey(ref)}.` };
    }
    if (!entry.ok) {
      return { ok: false, code: "invalid_app", message: `The app does not read: ${entry.problems.join("; ")}` };
    }
    return entry;
  }

  return {
    [APPS_SESSION_MINT_METHOD]: async ({ params, respond, client }) => {
      // The operator's page is always a paired device, so a credential always names the device that may renew it.
      const deviceId = client?.connect?.device?.id;
      if (!isOperatorCaller(client) || !deviceId) {
        return operatorOnly(respond, APPS_SESSION_MINT_METHOD);
      }
      const ref = readAppRef(params);
      if (!ref) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `${APPS_SESSION_MINT_METHOD} needs { source: "arc", name } or { source: "project", projectId, name }`,
          ),
        );
        return;
      }
      // A project's app is the person's own, opened once they have approved it, which is the next layer
      // (decision 4); until then only Arc's own apps open, and they never ask.
      if (ref.source !== "arc") {
        respond(true, {
          ok: false,
          code: "not_approved",
          message: "A project's app opens once you have approved it, and approving is not built yet.",
        });
        return;
      }
      try {
        const entry = await readableApp(ref);
        if (!entry.ok) {
          respond(true, entry);
          return;
        }
        // Whether the minting device itself carries owner authority, by the owner resolver's own test: an app never gets
        // more than the device that opened it (the #208 delta look, R7-1).
        const mintedByOwner = connectionCarriesOwnerAuthority({ scopes: client?.connect?.scopes });
        const record = sessions().mint({ ref, title: entry.manifest.title, mintedByDeviceId: deviceId, mintedByOwner });
        // The app only: the instance id is the frame's address, a capability, and stays out of the log.
        log.info({ evt: APP_SESSION_MINTED_EVT, app: appRefKey(ref) });
        respond(true, {
          ok: true,
          credential: record.credential, // secret-scan-ok -- the wire field, not a value
          instanceId: record.instanceId,
          src: appFrameSrc(record.instanceId),
          expiresAt: record.expiresAt,
        });
      } catch (error) {
        fault(respond, log, APPS_SESSION_MINT_METHOD, error);
      }
    },
    [APPS_SESSION_RENEW_METHOD]: async ({ params, respond, client }) => {
      if (!isOperatorCaller(client)) {
        return operatorOnly(respond, APPS_SESSION_RENEW_METHOD);
      }
      const credential =
        params && typeof params === "object" ? (params as { credential?: unknown }).credential : undefined;
      if (typeof credential !== "string" || !credential) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `${APPS_SESSION_RENEW_METHOD} needs credential`),
        );
        return;
      }
      try {
        const store = sessions();
        const record = store.get(credential);
        // Another device's credential, or one asked for by a connection with no device, answers as an ended one: only
        // the page that minted it keeps it alive.
        const deviceId = client?.connect?.device?.id;
        if (!record || !deviceId || record.mintedByDeviceId !== deviceId) {
          respond(true, ENDED);
          return;
        }
        const entry = await readableApp(record.ref);
        if (!entry.ok) {
          store.revokeForApp(record.ref);
          respond(true, ENDED);
          return;
        }
        const renewed = store.renew(credential);
        respond(true, renewed ? { ok: true, expiresAt: renewed.expiresAt } : ENDED);
      } catch (error) {
        fault(respond, log, APPS_SESSION_RENEW_METHOD, error);
      }
    },
    // The app's host sends this over the app's own connection when the person switches project, with the project it
    // stamps on every call. Nothing reads that stamp yet: the project fence that holds an app's call to it comes with
    // #206 (A-1123-01's second PR), so this answers yes and nothing more.
    [APPS_SESSION_CONTEXT_METHOD]: ({ respond }) => {
      respond(true, { ok: true });
    },
  };
}

function fault(respond: RespondFn, log: AppsLog, method: string, error: unknown): void {
  const cause = safeErrorCode(error);
  log.error({ evt: APPS_METHOD_FAILED_EVT, method, cause });
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.UNAVAILABLE,
      `The apps service could not finish ${method} (${cause}). The runtime log has the line.`,
    ),
  );
}
