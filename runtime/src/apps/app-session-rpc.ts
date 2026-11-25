/**
 * `apps.session.mint` and `apps.session.renew`: the operator's page opening an Arc app as its own client
 * (`app-credential.ts`).
 *
 * - `apps.session.mint { source: "arc" | "project", name, projectId? }` answers
 *   `{ ok: true, credential, instanceId, src, expiresAt }`: the credential the page connects the app with
 *   (`auth.appCredential`), the app's instance id, the frame's address `src` (`/__files__/app_<instanceId>/`) and when
 *   the credential ends unless renewed (epoch milliseconds). An app the registry does not hold answers
 *   `{ ok: false, code: "not_found" }`; one whose manifest or files fail, `{ ok: false, code: "invalid_app" }`.
 * - For an Arc app, `projectId` is the project the operator's page is in, and the app reaches that project and no
 *   other (decision D-eb4868af24c2, 23 Nov 2026). Absent, it is the Default Project; a project the store does not
 *   hold is a request error with `details.code: "invalid_project"`. A project's app is always scoped to its own.
 * - `apps.session.renew { credential }` answers `{ ok: true, expiresAt }` for a live credential this device minted,
 *   and `{ ok: false, code: "ended" }` otherwise; an app that has gone since ends its credential here.
 *
 * Both are WRITE, and both are the operator's own connection only (`isOperatorCaller`), from a paired device: an
 * agent's tool, the runtime's backend client and a connection with no device are refused (`operator_only`). This
 * installation's app minted by an owner's device is the operator (Frank, 24 Nov 2026, 23:00-23:03) and mints as that
 * device (`callerDeviceId`), with its own connection's scopes as the ceiling (`appScopesAtMint`), so an app never
 * opens one wider than itself. Every credential names the device that minted it, and only that device renews it.
 * Malformed parameters are a request error; a refusal about the app is an answer, as the other `apps.*` methods give
 * it.
 */

import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import { appConnectionOf, appScopesAtMint } from "./permissions/index.js";
import type { GatewayRequestHandlers, RespondFn } from "../gateway/server-methods/types.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import { APP_SESSION_MINTED_EVT, APPS_METHOD_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "./apps-log.js";
import { getProject } from "../projects/store.js";
import { readAppRef, readProjectId } from "./placements.js";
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
  /** Does the project store hold this project. */
  projectExists?: (projectId: string) => boolean;
  log?: AppsLog;
};

export const APP_INVALID_PROJECT_CODE = "invalid_project";

/** The project an Arc app's credential is scoped to: undefined for none named, null for one that is not there. */
function readScopeProjectId(params: unknown, projectExists: (projectId: string) => boolean): string | null | undefined {
  const raw = params && typeof params === "object" ? (params as { projectId?: unknown }).projectId : undefined;
  if (raw === undefined) {
    return undefined;
  }
  const projectId = readProjectId(raw);
  return projectId && projectExists(projectId) ? projectId : null;
}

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
  const projectExists = deps.projectExists ?? ((projectId: string) => getProject(projectId) !== null);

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
      // The operator's page is always a paired device, so a credential always names the device that may renew it. An
      // app that is the operator mints as the device that minted it, at that device's scopes or fewer (R7-1).
      const deviceId = callerDeviceId(client, sessions());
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
        const scopeProjectId = readScopeProjectId(params, projectExists);
        if (scopeProjectId === null) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, `${APPS_SESSION_MINT_METHOD} names no project this runtime holds`, {
              details: { code: APP_INVALID_PROJECT_CODE },
            }),
          );
          return;
        }
        const entry = await readableApp(ref);
        if (!entry.ok) {
          respond(true, entry);
          return;
        }
        // Whether the minting device itself carries owner authority, by the owner resolver's own test: an app never gets
        // more than the device that opened it (the #208 delta look, R7-1).
        const mintedByOwner = connectionCarriesOwnerAuthority({ scopes: client?.connect?.scopes });
        const record = sessions().mint({
          ref,
          title: entry.manifest.title,
          mintedByDeviceId: deviceId,
          mintedByOwner,
          // The device's own scopes for this installation's apps, so an app minted by an app holds no more than it.
          scopes: appScopesAtMint(ref, client?.connect?.scopes),
          ...(scopeProjectId ? { scopeProjectId } : {}),
        });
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
        const deviceId = callerDeviceId(client, store);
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
    // The app's host sends this when the person switches project, so the project it stamps on every call reaches the
    // gateway even while the app is quiet, and the connection's events follow it (`permissions/project-fence.ts`). The
    // gate has already held the call and set the connection's project; this answers the project it holds.
    [APPS_SESSION_CONTEXT_METHOD]: ({ respond, client }) => {
      const app = appConnectionOf(client);
      respond(true, { ok: true, projectId: app ? (app.currentProjectId ?? app.scopeProjectId) : null });
    },
  };
}

/**
 * The device a mint or renew speaks for: the connection's own paired device, or, for an app's connection (which has
 * none), the device that minted the app's credential. So a credential an app mints is renewed by the same device,
 * and its scopes are read from the app's own connection, never wider than the device's.
 */
function callerDeviceId(
  client: Parameters<GatewayRequestHandlers[string]>[0]["client"],
  store: AppCredentialStore,
): string | undefined {
  const app = appConnectionOf(client);
  return app ? store.get(app.credential)?.mintedByDeviceId : client?.connect?.device?.id;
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
