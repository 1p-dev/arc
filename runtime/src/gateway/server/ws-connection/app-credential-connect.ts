/**
 * The connect handshake's half of an Arc app's own connection (`apps/app-credential.ts`): what a connect frame with
 * `auth.appCredential` is, decided before anything else reads the frame's client, role, scopes or device.
 *
 * - A frame that names an app credential is an app's, and nothing else: an unknown or ended credential is refused
 *   outright, never tried as another kind of auth (as a refused local runtime capability is), and so is one sent
 *   beside a token, password, bootstrap token, device token or instance token.
 * - It must come from a browser page (an `Origin` header), so the origin check runs on it as on the Control UI: the
 *   page that holds the credential connects from the UI's own origin.
 * - The runtime writes the client: id `player-one-app`, mode `app`, the app's title as the display name, and nothing
 *   the frame claimed about its machine. Role `operator`; the scopes are the credential's (read and write).
 *
 * Pure: the store comes in as a parameter, and the caller applies the answer.
 */

import type { AppConnectionMark, AppCredentialRecord, AppCredentialStore } from "../../../apps/app-credential.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../../protocol/client-info.js";
import type { ConnectParams } from "../../protocol/index.js";

export type AppCredentialRefusal = "unknown-credential" | "not-alone" | "no-origin";

export type AppCredentialConnect =
  | { kind: "none" }
  | { kind: "refused"; reason: AppCredentialRefusal }
  | { kind: "authenticated"; record: AppCredentialRecord };

export function resolveAppCredentialConnect(params: {
  auth: ConnectParams["auth"];
  requestOrigin: string | undefined;
  sessions: AppCredentialStore;
}): AppCredentialConnect {
  const auth = params.auth;
  if (auth?.appCredential === undefined) {
    return { kind: "none" };
  }
  if (
    auth.token !== undefined ||
    auth.password !== undefined ||
    auth.bootstrapToken !== undefined ||
    auth.deviceToken !== undefined ||
    auth.platformToken !== undefined
  ) {
    return { kind: "refused", reason: "not-alone" };
  }
  if (!params.requestOrigin?.trim()) {
    return { kind: "refused", reason: "no-origin" };
  }
  const record = params.sessions.get(auth.appCredential);
  return record ? { kind: "authenticated", record } : { kind: "refused", reason: "unknown-credential" };
}

/** The client an app's connection is, whatever the frame said. The version is the frame's: it is the page's build. */
export function appClientInfo(record: AppCredentialRecord, version: string): ConnectParams["client"] {
  return {
    id: GATEWAY_CLIENT_IDS.APP,
    mode: GATEWAY_CLIENT_MODES.APP,
    displayName: record.title,
    version,
    platform: "web",
  };
}

/** What the connection carries in `client.internal.app`. */
export function appConnectionMark(record: AppCredentialRecord): AppConnectionMark {
  return {
    source: record.ref.source,
    name: record.ref.name,
    ...(record.ref.source === "project" ? { projectId: record.ref.projectId } : {}),
    scopeProjectId: record.scopeProjectId,
    title: record.title,
    credential: record.credential, // secret-scan-ok -- the wire field, not a value
    ...(record.mintedByOwner === true ? { mintedByOwner: true as const } : {}),
    ...(record.siteWide === true ? { siteWide: true as const } : {}),
    ...(record.siteWide === true && record.siteWidePageId ? { siteWidePageId: record.siteWidePageId } : {}),
    ...(record.siteWide === true && record.siteWideItemId ? { siteWideItemId: record.siteWideItemId } : {}),
  };
}
