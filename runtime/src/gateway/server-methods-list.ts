import { APPS_CHANGED_EVENT } from "../apps/events.js";
import { listChannelPlugins } from "../channels/plugins/index.js";
import { CONTACTS_MODES_CHANGED_EVENT } from "../notifications/modes-events.js";
import { WEB_UI_ALERT_EVENT } from "../notifications/web-ui.js";
import { UPDATES_STATUS_CHANGED_EVENT } from "../updates/events.js";
import { coreGatewayHandlers } from "./server-methods.js";

const BASE_METHODS = [
  "health",
  "logs.tail",
  "channels.status",
  "channels.ingress.check",
  "channels.logout",
  "connections.catalogue",
  "connections.list",
  "connections.requirements",
  "connections.status",
  "connections.start",
  "connections.disconnect",
  "connections.vaultClients",
  "connections.bindCustomOAuthClient",
  "channels.inbound.get",
  "status",
  "usage.status",
  "usage.clients",
  "usage.cost",
  "usage.apiKeys",
  "usage.log",
  "usage.summary",
  "tts.status",
  "tts.providers",
  "tts.enable",
  "tts.disable",
  "tts.convert",
  "tts.setProvider",
  "ui.prefs.get",
  "ui.prefs.set",
  "sidebar.chats.get",
  "sidebar.chats.list",
  "sidebar.chats.set_picture",
  "sidebar.chats.unread_summary",
  "project.setup.create",
  "workspace.create",
  "workspace.delete",
  "workspace.files.copy",
  "workspace.files.crossMove",
  "workspace.files.delete",
  "workspace.files.dirSummary",
  "workspace.files.download",
  "workspace.files.downloadDir",
  "workspace.files.list",
  "workspace.files.mkdir",
  "workspace.files.move",
  "workspace.files.rename",
  "workspace.files.search",
  "workspace.files.signUrl",
  "workspace.files.signUrlAll",
  "workspace.files.upload",
  "workspace.get",
  "workspace.getDefault",
  "workspace.list",
  "workspace.mount.add",
  "workspace.mount.history",
  "workspace.mount.list",
  "workspace.mount.progress",
  "workspace.mount.preflight",
  "workspace.mount.remove",
  "workspace.mount.resync",
  "workspace.pin",
  "workspace.providers.list",
  "workspace.rclone.status",
  "workspace.remote.connectForm",
  "workspace.remote.listDir",
  "workspace.remote.mkdir",
  "workspace.remotes.disconnect",
  "workspace.remotes.list",
  "workspace.setDefault",
  "workspace.sharepoint.attach",
  "workspace.sharepoint.sites.list",
  "workspace.sync",
  "workspace.sync.status",
  "workspace.syncAll",
  "workspace.touch",
  "config.get",
  "config.set",
  "config.apply",
  "config.patch",
  "config.schema",
  "config.schema.lookup",
  "exec.approvals.get",
  "exec.approvals.set",
  "exec.approvals.node.get",
  "exec.approvals.node.set",
  "exec.approval.list",
  "exec.approval.request",
  "exec.approval.waitDecision",
  "exec.approval.resolve",
  "permission.request.list",
  "permission.request.resolve",
  "wizard.start",
  "wizard.next",
  "wizard.cancel",
  "wizard.status",
  "talk.config",
  "talk.speak",
  "talk.mode",
  "models.list",
  "models.get",
  "models.news",
  "models.rankingSources",
  "routing.get",
  "routing.eligibleHarnesses",
  "routing.set",
  "routing.profiles.list",
  "routing.profiles.set",
  "routing.profiles.remove",
  "routing.profiles.assign",
  "routing.model.setIgnored",
  "routing.model.setNotRoutable",
  "routing.kind.set",
  "routing.kind.reset",
  "routing.test",
  "routing.providers",
  "routing.flagships",
  "routing.session.get",
  "routing.session.set",
  "routing.agentsMayAsk.set",
  "routing.activate",
  "routing.deactivate",
  "providers.list",
  "providers.get",
  "providers.available",
  "providers.set",
  "providers.delete",
  "providers.plans.check",
  "providers.plans.use",
  "providers.setEnabled",
  "providers.setAccountOrder",
  "providers.setAccountName",
  "providers.test",
  "providers.health",
  "providers.probe",
  "providers.testAccount",
  "providers.discover",
  "providers.connect",
  "providers.migrateFromEnv",
  "onboard.status",
  "onboard.oauth.start",
  "onboard.oauth.callback",
  "onboard.oauth.status",
  "onboard.auth.remove",
  "onboard.oauth.refresh",
  "tools.catalog",
  "agents.list",
  "agents.create",
  "agents.update",
  "agents.delete",
  "agents.files.list",
  "agents.files.get",
  "agents.files.set",
  "skills.status",
  "skills.bins",
  "skills.install",
  "skills.update",
  "update.run",
  "voicewake.get",
  "voicewake.set",
  "secrets.reload",
  "secrets.resolve",
  "sessions.list",
  "sessions.active",
  "queue.pause",
  "sessions.subscribe",
  "sessions.unsubscribe",
  "sessions.messages.open",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "sessions.preview",
  "sessions.create",
  "sessions.send",
  "sessions.abort",
  "sessions.title.set",
  "sessions.cache_status",
  "sessions.compaction.get",
  "sessions.modelCopy.list",
  "sessions.modelCopy.read",
  "sessions.harnessRequests.list",
  "sessions.harnessRequests.read",
  "sessions.patch",
  "sessions.bindings.list",
  "sessions.bindings.unbind",
  "sessions.execOverrides.list",
  "sessions.reload",
  "sessions.repoint",
  "sessions.reset",
  "sessions.delete",
  "last-sentry",
  "set-sentry",
  "system.resources.status",
  "system.resources.history",
  "system.resources.events",
  "system.queues.status",
  "system.resources.safeMode.clear",
  "system.resources.diskTestOverride.set",
  "system.resources.diskTestOverride.clear",
  "system.resources.cpuTestOverride.set",
  "system.resources.cpuTestOverride.clear",
  "engram.coordinator.status",
  "engram.coordinator.settings.update",
  "engram.coordinator.cooldown.clear",
  "engram.coordinator.reenable",
  "engram.memory.cooldown.clear",
  "engram.memory.settings.update",
  "engram.queue.list",
  "engram.queue.cancel",
  "engram.runs.list",
  "engram.trigger",
  "wake",
  "node.pair.request",
  "node.pair.list",
  "node.pair.approve",
  "node.pair.reject",
  "node.pair.verify",
  "device.pair.list",
  "device.pair.approve",
  "device.pair.reject",
  "device.pair.remove",
  "device.pair.forget",
  "device.pair.forgetStale",
  "device.pair.rename",
  "device.phoneControl.lock",
  "device.token.rotate",
  "device.token.revoke",
  "node.rename",
  "node.list",
  "node.describe",
  "node.pending.drain",
  "node.pending.enqueue",
  "node.invoke",
  "node.pending.pull",
  "node.pending.ack",
  "node.unpair.self",
  "node.invoke.result",
  "node.event",
  "node.canvas.capability.refresh",
  "cron.list",
  "cron.status",
  "cron.callbacks",
  "cron.add",
  "cron.update",
  "cron.remove",
  "cron.run",
  "cron.runs",
  "cron.attempt",
  "cron.resetAttempts",
  "webhook.create",
  "gateway.identity.get",
  // Plugin-registered until plugin-migration chunk 14 moved it into
  // `systemHandlers`; listed by name because the rest of that map is already
  // listed by name and spreading it would newly advertise nothing.
  "gateway.restart",
  "system-presence",
  "system-event",
  "send",
  "agent",
  "agent.identity.get",
  "agent.wait",
  "browser.request",
  // WebChat WebSocket-native chat methods
  "chat.history",
  "chat.history.page",
  "chat.reports.list",
  "chat.abort",
  "chat.answerFailed",
  "chat.compact",
  "chat.deleteMessage",
  "chat.fork",
  "chat.rewind",
  "chat.send",
];

/**
 * Methods that exist and are deliberately NOT in the hello frame. Everything
 * else a client can call is advertised, so an omission has to be argued for
 * here rather than achieved by forgetting.
 */
const UNADVERTISED_METHODS = new Set([
  // The handshake itself. A client that could read this list has already used it.
  "connect",
  // Fault injection is an operator drill; the spec routes visibility of an
  // active one through providers.health, not through the method list.
  // private-repo/1p/plans/single-source-of-truth/sections/09-fault-injection.md s6.
  "faults.set",
  "faults.clear",
  "faults.list",
]);

/**
 * What a client sees as `features.methods` in the hello frame: BASE_METHODS,
 * every registered core handler, and whatever the loaded channel plugins add,
 * minus the deliberate omissions above.
 *
 * Derived from the handlers rather than listed by hand, because the hand-kept
 * version was wrong. `listGatewayMethods` used to be BASE_METHODS plus a few
 * handler maps named one at a time, so a method that stopped being
 * plugin-registered and became a core handler silently left the frame unless
 * somebody remembered to name it. Chunk 09's 31 session_index / trash methods
 * left it that way, and 34 core handlers had never been in it at all. Deriving
 * it means every future move is advertised without anyone remembering.
 *
 * BASE_METHODS stays in the union rather than being replaced by it: six of its
 * names -- exec.approval.list / request / waitDecision / resolve and
 * secrets.reload / resolve -- are ws-layer `extraHandlers`, built in
 * server.impl.ts with runtime dependencies and never present in
 * `coreGatewayHandlers`. Dropping BASE_METHODS would drop them from the frame.
 */
export function listGatewayMethods(): string[] {
  const channelMethods = listChannelPlugins().flatMap((plugin) => plugin.gatewayMethods ?? []);
  return Array.from(new Set([...BASE_METHODS, ...Object.keys(coreGatewayHandlers), ...channelMethods])).filter(
    (method) => !UNADVERTISED_METHODS.has(method),
  );
}

export { UNADVERTISED_METHODS };

export const GATEWAY_EVENTS = [
  "connect.challenge",
  "agent",
  "chat",
  "chat.queue",
  "chat.queue.held.changed",
  "session.message",
  // Who is in a chat changed; to that chat's own subscribers, the key only.
  "session.participants.changed",
  // Which contacts changed; ids only, to operators who may read contacts.
  "contacts.changed",
  // A contact's notification modes or active mode changed; metadata only (WRITE_SCOPE).
  CONTACTS_MODES_CHANGED_EVENT,
  // A card in a chat moved (answered, reopened, closed, updated); its numbers
  // only, to that chat's own subscribers, who read `ui.cards.get` again.
  "ui.cards.changed",
  // A chat's tabs changed (private-repo/1p/plans/panels/); its revision only, to that chat's
  // own subscribers, who read `panels.get` again.
  "panels.changed",
  // Arc apps or their placements changed (apps/events.ts); a revision only, to every operator page,
  // which reads `apps.list` or `apps.placements` again.
  APPS_CHANGED_EVENT,
  // A share changed (private-repo/1p/plans/shared-documents/ D30); ids and a revision only,
  // to every operator page, which reads `shares.list` or `shares.get` again.
  "shares.changed",
  // An agent's voice changed (voice/voice-config-events.ts); its id only, to the
  // operator pages that may read it, which read `voice.config.get` again.
  "voice.config.changed",
  // Live composer dictation events (interim/final/error/closed), delivered only
  // to the connection that opened the take (`broadcastToConnIds`).
  "voice.dictation.event",
  // Which teams changed (private-repo/1p/plans/teams/PLAN.md); ids only, to
  // every operator page that may read teams, which reads `teams.list` or `teams.get` again.
  "teams.changed",
  // Something in an arc changed (`arc-live/events.ts`): a journal entry, a
  // session row or a division, saying which, to every operator page that may
  // read, which patches what it shows or reads `arc.tree` again.
  "arc.changed",
  "session.tool",
  "sessions.changed",
  "presence",
  "tick",
  "talk.mode",
  "shutdown",
  "health",
  "sentry",
  "system.resources.pressure",
  "system.resources.posture",
  "cron",
  "node.pair.requested",
  "node.pair.resolved",
  "node.invoke.request",
  "device.pair.requested",
  "device.pair.resolved",
  "voicewake.changed",
  "exec.approval.requested",
  "exec.approval.resolved",
  "permission.request.changed",
  "routing.event",
  "engram.coordinator.updated",
  // The instance header changed: same payload as the `instance.overview` reply,
  // minus the per-connection `user` (one fan-out cannot carry a field that
  // differs per recipient). Broadcast to operators; pushed to a node only once
  // it has called the method on its current connection.
  "instance.overview.changed",
  "ui.prefs.updated",
  // Signed updates.1p.dev/latest.json status changed: same snapshot as `updates.status`,
  // broadcast to READ-scoped operator connections (never to node-role companions).
  UPDATES_STATUS_CHANGED_EVENT,
  // Web UI notification channel alert (`notifications/web-ui.ts`, N-03): metadata
  // only, pushed to connected web UI browsers with operator write scope.
  WEB_UI_ALERT_EVENT,
  // The control plane's upgrade status for this instance changed: the same
  // `status` the `platform.upgrade.status` reply carries. To operators only
  // (private-repo/1p/plans/platform-sign-in/, "Platform link"; `platform/platform-link.ts`).
  "platform.upgrade.changed",
];
