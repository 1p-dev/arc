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
 * agent's tool, the runtime's backend client, an app's own connection and a connection with no device are refused
 * (`operator_only`): the method gate refuses both to every app (`APP_SESSION_METHODS`, `apps/permissions/`), and
 * an app's connection has no device of its own. A credential carries the minting device's scopes for this
 * installation's apps (`appScopesAtMint`), never more. Every credential names the device that minted it, and only
 * that device renews it.
 * Malformed parameters are a request error; a refusal about the app is an answer, as the other `apps.*` methods give
 * it.
 */

import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "../gateway/server-methods/types.js";
import { getProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import {
  APP_SESSION_MINTED_EVT,
  APP_SITE_WIDE_MINT_EVT,
  APPS_METHOD_FAILED_EVT,
  appsLog,
  safeErrorCode,
  type AppsLog,
} from "./apps-log.js";
import { findSiteWideAppItem, isPageId } from "./pages.js";
import { appConnectionOf, appScopesAtMint } from "./permissions/index.js";
import { readAppPages, readAppRef, readProjectId } from "./placements.js";
import { hasAppSiteWideConfirm, siteWideConfirmMissingMessage, siteWideConfirmReason } from "./site-wide-confirm.js";
import { appRefKey, type AppEntry, type AppPage, type AppRef } from "./types.js";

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
  /** Reads stored configurable pages (`apps.pages`) so mint resolves `scope: "site"` server-side. */
  readPages?: () => AppPage[];
  /** Checks whether `ref` has a recorded one-time whole-site confirmation in `apps.siteWide`. */
  hasSiteWideConfirm?: (ref: AppRef) => boolean;
  /** Checks whether `projectId` is a pretend project (fail closed on throw). */
  isPretendProject?: (projectId: string) => boolean;
  /** Override for `appIsThisInstallations` in tests standing in for a downloaded app. */
  isThisInstallations?: (app: Pick<AppRef, "source" | "name"> & { projectId?: string }) => boolean;
  log?: AppsLog;
};

export const APP_INVALID_PROJECT_CODE = "invalid_project";
export const APP_SITE_WIDE_NOT_CONFIRMED_CODE = "site_wide_not_confirmed";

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
      // A project's app opens as Arc's own do, with no approval step: this installation's apps act as its UI does
      // (Frank's ruling, the plan repo D-1125-app-reach-in-org-view; A-1126-04). Its project is the one in its ref, which must
      // be a project this runtime holds, and its calls are held to that project unless one names another project the store
      // holds, as for Arc's own (`app-credential.ts`, `permissions/project-fence.ts`).
      // Only an app from outside this installation, when there is such a source, stays outside: `appIsThisInstallations`
      // (`permissions/installation.ts`) is the one place that decides.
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
        // Site-wide scope is read strictly from stored `apps.pages` by optional `(pageId, itemId)`, never from any
        // frame/request claim (`siteWide`, `allProjects`, `scope`). With no matching `scope: "site"` item for `ref`,
        // `siteWide` stays false.
        const rawPageId = params && typeof params === "object" ? (params as { pageId?: unknown }).pageId : undefined;
        const rawItemId = params && typeof params === "object" ? (params as { itemId?: unknown }).itemId : undefined;
        const siteWideItem =
          isPageId(rawPageId) && isPageId(rawItemId)
            ? findSiteWideAppItem((deps.readPages ?? readAppPages)(), ref, rawPageId, rawItemId)
            : null;
        if (siteWideItem) {
          const effectiveScopeProjectId =
            ref.source === "project" ? ref.projectId : (scopeProjectId ?? DEFAULT_PROJECT_ID);
          const confirmReason = siteWideConfirmReason({
            ref,
            scopeProjectId: effectiveScopeProjectId,
            ...(deps.isThisInstallations ? { isThisInstallations: deps.isThisInstallations } : {}),
            ...(deps.isPretendProject ? { isPretendProject: deps.isPretendProject } : {}),
          });
          if (confirmReason !== null && !(deps.hasSiteWideConfirm ?? hasAppSiteWideConfirm)(ref)) {
            respond(true, {
              ok: false,
              code: APP_SITE_WIDE_NOT_CONFIRMED_CODE,
              reason: confirmReason,
              message: siteWideConfirmMissingMessage(confirmReason),
            });
            return;
          }
        }
        // Whether the minting device itself carries owner authority, by the owner resolver's own test: an app never gets
        // more than the device that opened it (the #208 delta look, R7-1).
        const mintedByOwner = connectionCarriesOwnerAuthority({ scopes: client?.connect?.scopes });
        const record = sessions().mint({
          ref,
          title: entry.manifest.title,
          mintedByDeviceId: deviceId,
          mintedByOwner,
          // The minting device's own scopes for this installation's apps: an app never holds more than that device.
          scopes: appScopesAtMint(ref, client?.connect?.scopes),
          ...(scopeProjectId ? { scopeProjectId } : {}),
          ...(siteWideItem
            ? { siteWide: true, siteWidePageId: siteWideItem.pageId, siteWideItemId: siteWideItem.itemId }
            : {}),
        });
        // The app only: the instance id is the frame's address, a capability, and stays out of the log.
        log.info({ evt: APP_SESSION_MINTED_EVT, app: appRefKey(ref) });
        if (record.siteWide && record.siteWidePageId && record.siteWideItemId) {
          log.info({
            evt: APP_SITE_WIDE_MINT_EVT,
            app: appRefKey(ref),
            pageId: record.siteWidePageId,
            itemId: record.siteWideItemId,
          });
        }
        respond(true, {
          ok: true,
          credential: record.credential, // secret-scan-ok -- the wire field, not a value
          instanceId: record.instanceId,
          src: appFrameSrc(record.instanceId),
          expiresAt: record.expiresAt,
          ...(record.siteWide === true ? { siteWide: true } : {}),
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
        if (record.siteWide) {
          const stillSiteWide =
            findSiteWideAppItem(
              (deps.readPages ?? readAppPages)(),
              record.ref,
              record.siteWidePageId,
              record.siteWideItemId,
            ) !== null;
          if (!stillSiteWide) {
            store.revoke(credential);
            respond(true, ENDED);
            return;
          }
          const confirmReason = siteWideConfirmReason({
            ref: record.ref,
            scopeProjectId: record.scopeProjectId,
            ...(deps.isThisInstallations ? { isThisInstallations: deps.isThisInstallations } : {}),
            ...(deps.isPretendProject ? { isPretendProject: deps.isPretendProject } : {}),
          });
          if (confirmReason !== null && !(deps.hasSiteWideConfirm ?? hasAppSiteWideConfirm)(record.ref)) {
            store.revoke(credential);
            respond(true, ENDED);
            return;
          }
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
