import { listChannelPlugins } from "../channels/plugins/index.js";
import { GATEWAY_EVENT_UPDATE_AVAILABLE } from "./events.js";
import { coreGatewayHandlers } from "./server-methods.js";

const BASE_METHODS = [
  "health",
  "doctor.memory.status",
  "logs.tail",
  "channels.status",
  "channels.ingress.check",
  "channels.logout",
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
  "sidebar.chats.list",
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
  "wizard.start",
  "wizard.next",
  "wizard.cancel",
  "wizard.status",
  "talk.config",
  "talk.speak",
  "talk.mode",
  "models.list",
  "models.get",
  "routing.get",
  "routing.set",
  "routing.model.setIgnored",
  "routing.test",
  "routing.providers",
  "routing.flagships",
  "routing.session.get",
  "routing.session.set",
  "routing.activate",
  "routing.deactivate",
  "providers.list",
  "providers.get",
  "providers.available",
  "providers.set",
  "providers.delete",
  "providers.setEnabled",
  "providers.setOrder",
  "providers.setAccountOrder",
  "providers.setAccountName",
  "providers.test",
  "providers.health",
  "providers.probe",
  "providers.discover",
  "providers.connect",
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
  // Session-scoped conversation modes (speak-back). Core since
  // plugin-migration chunk 12; listed here so the announced method list is the
  // same one clients saw while the plugin registered it.
  "chat.mode",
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
  "sessions.patch",
  "sessions.reload",
  "sessions.repoint",
  "sessions.reset",
  "sessions.delete",
  "sessions.compact",
  "last-sentry",
  "set-sentry",
  "system.resources.status",
  "system.resources.history",
  "system.resources.events",
  "system.resources.safeMode.clear",
  "system.resources.diskTestOverride.set",
  "system.resources.diskTestOverride.clear",
  "system.resources.cpuTestOverride.set",
  "system.resources.cpuTestOverride.clear",
  "engram.coordinator.status",
  "engram.coordinator.settings.update",
  "engram.coordinator.cooldown.clear",
  "engram.coordinator.reenable",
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
  "node.invoke.result",
  "node.event",
  "node.canvas.capability.refresh",
  "cron.list",
  "cron.status",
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
  // planning/single-source-of-truth/fault-injection-spec.md s6.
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
  return Array.from(
    new Set([...BASE_METHODS, ...Object.keys(coreGatewayHandlers), ...channelMethods]),
  ).filter((method) => !UNADVERTISED_METHODS.has(method));
}

export { UNADVERTISED_METHODS };

export const GATEWAY_EVENTS = [
  "connect.challenge",
  "agent",
  "chat",
  "session.message",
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
  "routing.event",
  "engram.coordinator.updated",
  "ui.prefs.updated",
  GATEWAY_EVENT_UPDATE_AVAILABLE,
];
