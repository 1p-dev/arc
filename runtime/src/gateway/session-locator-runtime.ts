import { scheduleChatPictureSweep } from "../sidebar/chat-picture-files.js";
import { startLastReplyFill, stopLastReplyFill } from "../sidebar/last-reply-fill.js";
import {
  startOperatorParticipationBackfill,
  stopOperatorParticipationBackfill,
} from "../sidebar/operator-participation-backfill.js";
import {
  prioritizeSessionLocator,
  startSessionLocatorCatchupWorker,
  stopSessionLocatorCatchupWorker,
} from "./chat-history-index.js";
import { provisionHistoryReadServiceCredential } from "./session-locator-history-credential.js";

const SURFACE_PRIORITY_BRIDGE = Symbol.for("player-one.session-locator.surface-priority");

type SurfacePriorityBridge = (sessionKey: string) => void;

const prioritizeSurfaceSession: SurfacePriorityBridge = (sessionKey) => {
  prioritizeSessionLocator(sessionKey, "surface");
};

function runtimeGlobal(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

/** Start catch-up, credential provisioning and the process-local surface bridge. */
export function startSessionLocatorRuntime(
  params: {
    onCredentialError?: (error: unknown) => void;
  } = {},
): void {
  try {
    provisionHistoryReadServiceCredential();
  } catch (error) {
    params.onCredentialError?.(error);
  }
  runtimeGlobal()[SURFACE_PRIORITY_BRIDGE] = prioritizeSurfaceSession;
  startSessionLocatorCatchupWorker();
  startOperatorParticipationBackfill();
  startLastReplyFill();
  scheduleChatPictureSweep();
}

/** Stop catch-up and remove only the bridge installed by this module instance. */
export function stopSessionLocatorRuntime(): void {
  const root = runtimeGlobal();
  if (root[SURFACE_PRIORITY_BRIDGE] === prioritizeSurfaceSession) {
    delete root[SURFACE_PRIORITY_BRIDGE];
  }
  stopSessionLocatorCatchupWorker();
  stopOperatorParticipationBackfill();
  stopLastReplyFill();
}
