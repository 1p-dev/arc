import { getAppCredentialStore } from "../apps/app-credential.js";
import { APPS_CHANGED_EVENT } from "../apps/events.js";
import { appConnectionOf, appHearsEvent, appHearsPayload, type AppProjectLookup } from "../apps/permissions/index.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { countWsFrameOut, recordWsFanout } from "../infra/ws-metrics.js";
import { CONTACTS_MODES_CHANGED_EVENT } from "../notifications/modes-events.js";
import { WEB_UI_ALERT_EVENT } from "../notifications/web-ui.js";
import { UPDATES_STATUS_CHANGED_EVENT } from "../updates/events.js";
import { appProjectLookup } from "./app-project-lookup.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import {
  isCardOnlyBroadcastEvent,
  isOwnerVisibilityClient,
  redactBroadcastEventForNonOwner,
} from "./owner-failure-visibility.js";
import { platformCallerHearsEvent, type PlatformCallerSessionLookup } from "./platform-caller-session.js";
import { isPlatformCallerClient, redactPlatformCallerEventPayload } from "./platform-caller.js";
import { MAX_BUFFERED_BYTES } from "./server-constants.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { logWs, shouldLogWs, summarizeAgentEventForWsLog } from "./ws-log.js";

export const EVENT_SCOPE_GUARDS: Record<string, string[]> = {
  "exec.approval.requested": [APPROVALS_SCOPE],
  "exec.approval.resolved": [APPROVALS_SCOPE],
  // Permission request lifecycle changes (raised, answered, expired): matches
  // `permission.request.list` and `permission.request.resolve` (ADMIN_SCOPE).
  "permission.request.changed": [ADMIN_SCOPE],
  "device.pair.requested": [PAIRING_SCOPE],
  "device.pair.resolved": [PAIRING_SCOPE],
  "node.pair.requested": [PAIRING_SCOPE],
  "node.pair.resolved": [PAIRING_SCOPE],
  "sessions.changed": [READ_SCOPE],
  "session.message": [READ_SCOPE],
  // Live chat and agent turn events match the session read scope (`chat.history`, `sessions.list`).
  // Software platform callers and Arc apps keep their own-session and project checks, and subscribed
  // nodes continue to receive session events through `nodeSendToSession`.
  chat: [READ_SCOPE],
  agent: [READ_SCOPE],
  // Error-held composer queue change signal (sessionKey and held flag only, no message text);
  // matches `chat.queue.held` and `sessions.list` (READ_SCOPE), fenced from apps and software callers.
  "chat.queue.held.changed": [READ_SCOPE],
  // The key only, to a chat's own subscribers; what changed is
  // `session.participants.get`, which asks the write scope on its own.
  "session.participants.changed": [READ_SCOPE],
  // Contact ids only; what they are now is `contacts.list`, which asks the
  // write scope, so a connection that cannot read contacts is not told.
  "contacts.changed": [WRITE_SCOPE],
  // Contact mode change metadata only (`contactId`, `activeModeId`, `modeName`,
  // `setAt`, `endsAt`); matches `contacts.changed` and `contacts.modes.*`.
  [CONTACTS_MODES_CHANGED_EVENT]: [WRITE_SCOPE],
  // An agent's voice changed; its id only. What it is now is `voice.config.get`,
  // which asks the write scope, so the event asks the same.
  "voice.config.changed": [WRITE_SCOPE],
  // Live dictation transcript events: sent only to the connection that started
  // the take (`broadcastToConnIds`), guarded at WRITE_SCOPE like `voice.dictation.*`.
  "voice.dictation.event": [WRITE_SCOPE],
  // A card moved; its numbers only, to the chat's own subscribers. What it
  // shows now is `ui.cards.get`, which is READ, so the event asks the same.
  "ui.cards.changed": [READ_SCOPE],
  // A chat's tabs changed; its revision only, to the chat's own subscribers.
  // What they are now is `panels.get`, which is READ, so the event asks the same.
  "panels.changed": [READ_SCOPE],
  // Arc apps or their placements changed; a revision only. What they are now is `apps.list` or
  // `apps.placements`, which ask the write scope (they read every project's workspace), so the
  // event asks the same.
  [APPS_CHANGED_EVENT]: [WRITE_SCOPE],
  // A preference of the person's changed, with its new value. All of them are `ui.prefs.get`,
  // which is READ, so the event asks the same.
  "ui.prefs.updated": [READ_SCOPE],
  // A share changed; ids and a revision only. What it is now is `shares.list`
  // or `shares.get`, which are READ, so the event asks the same (D30).
  "shares.changed": [READ_SCOPE],
  // Which teams changed; ids only. What they are now is `teams.list` or
  // `teams.get`, which are READ, so the event asks the same.
  "teams.changed": [READ_SCOPE],
  // Something in an arc changed: a journal entry, a session row or a division.
  // What it is now is `arc.tree`, `arc.waiting` or `journal.query`, which are
  // READ, so the event asks the same.
  "arc.changed": [READ_SCOPE],
  "session.tool": [READ_SCOPE],
  "system.resources.pressure": [READ_SCOPE],
  "system.resources.posture": [READ_SCOPE],
  "engram.coordinator.updated": [READ_SCOPE],
  // Operator half of `instance.overview.changed` (READ scope matches
  // `instance.overview`); node watchers receive updates via the explicit
  // per-watcher fan-out in `server-maintenance.ts`.
  "instance.overview.changed": [READ_SCOPE],
  // Web UI notification channel alert (`notifications/web-ui.ts`): metadata
  // only (itemId, kind, level, tags). Restricted to owner-scoped operator
  // sessions (ADMIN) so write-only paired devices never receive live Inbox
  // itemIds.
  [WEB_UI_ALERT_EVENT]: [ADMIN_SCOPE],
  // The control plane's upgrade status for this instance moved. The READ scope
  // matches the method: an operator who may call `platform.upgrade.status` may
  // hear that its answer changed, and the role check keeps it off node-role
  // companions, which have no upgrade banner to draw.
  "platform.upgrade.changed": [READ_SCOPE],
  // Signed updates.1p.dev/latest.json status changed. Matches `updates.status`
  // (READ scope) and keeps update notices off node-role companions.
  [UPDATES_STATUS_CHANGED_EVENT]: [READ_SCOPE],
};

export type GatewayBroadcastStateVersion = {
  presence?: number;
  health?: number;
};

export type GatewayBroadcastOpts = {
  dropIfSlow?: boolean;
  stateVersion?: GatewayBroadcastStateVersion;
};

export type GatewayBroadcastFn = (event: string, payload: unknown, opts?: GatewayBroadcastOpts) => void;

export type GatewayBroadcastToConnIdsFn = (
  event: string,
  payload: unknown,
  connIds: ReadonlySet<string>,
  opts?: GatewayBroadcastOpts,
) => void;

function hasEventScope(
  client: GatewayWsClient,
  event: string,
  payload: unknown,
  projects: AppProjectLookup,
  platformSessionLookup?: PlatformCallerSessionLookup,
): boolean {
  if (client.internal?.localRuntimeCapability) {
    return false;
  }
  // Software platform callers (D-1126): receive only events for sessions they started and
  // non-conversation installation events (`gateway/platform-caller.ts`), modeled on the app fence.
  if (isPlatformCallerClient(client)) {
    return platformCallerHearsEvent(client, event, payload, platformSessionLookup);
  }
  const required = EVENT_SCOPE_GUARDS[event];
  // An Arc app hears nothing once its credential has ended, and nothing about a session outside its project. This
  // installation's apps hear approvals and pairings when their scopes allow; a downloaded app never (`apps/permissions/`).
  const app = appConnectionOf(client);
  if (
    app &&
    (!appHearsEvent(app, required, getAppCredentialStore()) || !appHearsPayload(app, payload, projects, event))
  ) {
    return false;
  }
  if (!required) {
    return true;
  }
  const role = client.connect.role ?? "operator";
  if (role !== "operator") {
    return false;
  }
  const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
  if (scopes.includes(ADMIN_SCOPE)) {
    return true;
  }
  if (required.includes(READ_SCOPE)) {
    return scopes.includes(READ_SCOPE) || scopes.includes(WRITE_SCOPE);
  }
  return required.some((scope) => scopes.includes(scope));
}

/**
 * One event as the bytes shared by every recipient that sees the same payload. `ws` encodes a string again for each
 * socket it is given to, so a frame for 150 connections was encoded 150 times; one buffer is encoded here once per
 * distinct view and shared within that group. Sharing is safe because a server's frames are not masked, so `ws` never
 * writes into the buffer.
 */
function encodeEventFrame(frame: {
  event: string;
  payload: unknown;
  seq: number | undefined;
  stateVersion: GatewayBroadcastStateVersion | undefined;
}): Buffer {
  return Buffer.from(JSON.stringify({ type: "event", ...frame }), "utf8");
}

/** A buffer goes out as a binary message unless `ws` is told otherwise, and every client reads events as text. */
const TEXT_FRAME = { binary: false } as const;

export function createGatewayBroadcaster(params: {
  clients: Set<GatewayWsClient>;
  /** The project lookups an app's events are fenced with; the stores' own unless a test hands in a fake. */
  appProjects?: AppProjectLookup;
  /** Session lookup for software platform-caller event fencing; `loadSessionEntry` unless a test hands in a fake. */
  platformSessionLookup?: PlatformCallerSessionLookup;
}) {
  const appProjects = params.appProjects ?? appProjectLookup;
  const platformSessionLookup = params.platformSessionLookup;
  let seq = 0;

  const broadcastInternal = (
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
    targetConnIds?: ReadonlySet<string>,
  ) => {
    if (params.clients.size === 0) {
      return;
    }
    const isTargeted = Boolean(targetConnIds);
    const eventSeq = isTargeted ? undefined : ++seq;
    // Fan-out cost: this one encoding plus every recipient's send (ws-metrics.ts).
    const startedAt = performance.now();
    let recipients = 0;
    let dropped = 0;
    let slowClosed = 0;
    const cardOnlyEvent = isCardOnlyBroadcastEvent(event, payload);
    let ownerFrame: Buffer | undefined;
    const getOwnerFrame = (): Buffer =>
      (ownerFrame ??= encodeEventFrame({
        event,
        payload,
        seq: eventSeq,
        stateVersion: opts?.stateVersion,
      }));
    let nonOwnerPayload: { changed: boolean; payload: unknown } | undefined;
    let nonOwnerFrame: Buffer | undefined;
    let softwareFrame: Buffer | undefined;
    if (shouldLogWs()) {
      const logMeta: Record<string, unknown> = {
        event,
        seq: eventSeq ?? "targeted",
        clients: params.clients.size,
        targets: targetConnIds ? targetConnIds.size : undefined,
        dropIfSlow: opts?.dropIfSlow,
        presenceVersion: opts?.stateVersion?.presence,
        healthVersion: opts?.stateVersion?.health,
      };
      if (event === "agent") {
        Object.assign(logMeta, summarizeAgentEventForWsLog(payload));
      }
      logWs("out", "event", logMeta);
    }
    for (const c of params.clients) {
      if (targetConnIds && !targetConnIds.has(c.connId)) {
        continue;
      }
      if (!hasEventScope(c, event, payload, appProjects, platformSessionLookup)) {
        continue;
      }
      const ownerReader = isOwnerVisibilityClient(c);
      if (cardOnlyEvent && !ownerReader) {
        continue;
      }
      const buffered = c.socket.bufferedAmount;
      const slow = buffered > MAX_BUFFERED_BYTES;
      if (slow && opts?.dropIfSlow) {
        dropped += 1;
        continue;
      }
      if (slow) {
        slowClosed += 1;
        try {
          c.socket.close(1008, "slow consumer");
        } catch {
          /* ignore */
        }
        continue;
      }
      let outFrame: Buffer;
      if (ownerReader) {
        outFrame = getOwnerFrame();
      } else {
        nonOwnerPayload ??= redactBroadcastEventForNonOwner(event, payload);
        if (isPlatformCallerClient(c)) {
          if (softwareFrame === undefined) {
            const redacted = redactPlatformCallerEventPayload(event, nonOwnerPayload.payload);
            if (redacted.changed) {
              softwareFrame = encodeEventFrame({
                event,
                payload: redacted.payload,
                seq: eventSeq,
                stateVersion: opts?.stateVersion,
              });
            } else if (nonOwnerPayload.changed) {
              nonOwnerFrame ??= encodeEventFrame({
                event,
                payload: nonOwnerPayload.payload,
                seq: eventSeq,
                stateVersion: opts?.stateVersion,
              });
              softwareFrame = nonOwnerFrame;
            } else {
              softwareFrame = getOwnerFrame();
            }
          }
          outFrame = softwareFrame;
        } else {
          if (nonOwnerFrame === undefined) {
            nonOwnerFrame = nonOwnerPayload.changed
              ? encodeEventFrame({
                  event,
                  payload: nonOwnerPayload.payload,
                  seq: eventSeq,
                  stateVersion: opts?.stateVersion,
                })
              : getOwnerFrame();
          }
          outFrame = nonOwnerFrame;
        }
      }
      recipients += 1;
      countWsFrameOut(c.wsStats, outFrame.length, buffered);
      try {
        c.socket.send(outFrame, TEXT_FRAME);
      } catch {
        /* ignore */
      }
    }
    const costMs = performance.now() - startedAt;
    recordWsFanout(event, recipients, costMs, dropped, slowClosed);
    // All synchronous: a named loop holder (per event type in the fan-out window).
    recordLoopHolder("ws-fanout", costMs);
  };

  const broadcast: GatewayBroadcastFn = (event, payload, opts) => broadcastInternal(event, payload, opts);

  const broadcastToConnIds: GatewayBroadcastToConnIdsFn = (event, payload, connIds, opts) => {
    if (connIds.size === 0) {
      return;
    }
    broadcastInternal(event, payload, opts, connIds);
  };

  return { broadcast, broadcastToConnIds };
}
