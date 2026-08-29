/**
 * The hello frame's `features.methods`, pinned as an explicit list.
 *
 * `listGatewayMethods()` derives the set from the registered handlers now
 * (BASE_METHODS union every core handler, minus `UNADVERTISED_METHODS`), which
 * is what stops a method silently leaving the frame when it moves out of the
 * plugin and becomes a core handler. Derivation on its own would make the
 * opposite mistake possible -- a new handler joining the frame because someone
 * added a handler, not because they meant to publish it -- so the exact set is
 * written out here. A handler that is neither in this list nor in
 * `UNADVERTISED_METHODS` fails, which makes every addition a decision.
 *
 * Written at plugin-migration chunk 14. Update it deliberately, in the commit
 * that adds or removes the method -- it has already earned its keep once:
 * `chat.mode` became a core handler in chunk 12 while this list was in flight,
 * and the list is what said so.
 */
import { describe, expect, it } from "vitest";

import { listChannelPlugins } from "../channels/plugins/index.js";
import { coreGatewayHandlers } from "./server-methods.js";
import { listGatewayMethods, UNADVERTISED_METHODS } from "./server-methods-list.js";

/** Every method the gateway advertises, from BASE_METHODS and the handlers. */
const ADVERTISED = [
  "agent",
  "agent-tags.bulk",
  "agent-tags.get",
  "agent-tags.list",
  "agent-tags.reorder",
  "agent-tags.set",
  "agent.examplePrompts",
  "agent.identity.get",
  "agent.wait",
  "agents.create",
  "agents.delete",
  "agents.files.get",
  "agents.files.list",
  "agents.files.set",
  "agents.list",
  "agents.update",
  "apikeys.create",
  "apikeys.list",
  "apikeys.revoke",
  "apikeys.setPreview",
  "browser.request",
  "channel.pair.approve",
  "channel.pair.list",
  "channels.ingress.check",
  "channels.logout",
  "channels.status",
  "chat.abort",
  "chat.activity",
  "chat.deleteMessage",
  "chat.fork",
  "chat.history",
  "chat.history.page",
  "chat.inject",
  "chat.mode",
  "chat.reports.list",
  "chat.rewind",
  "chat.send",
  "config.apply",
  "config.get",
  "config.openFile",
  "config.patch",
  "config.schema",
  "config.schema.lookup",
  "config.set",
  "cooldowns.clear",
  "cooldowns.list",
  "cron.add",
  "cron.attempt",
  "cron.list",
  "cron.remove",
  "cron.resetAttempts",
  "cron.run",
  "cron.runs",
  "cron.status",
  "cron.update",
  "device.pair.approve",
  "device.pair.list",
  "device.pair.reject",
  "device.pair.remove",
  "device.token.revoke",
  "device.token.rotate",
  "doctor.memory.status",
  "endpoints.list",
  "engram.coordinator.cooldown.clear",
  "engram.coordinator.reenable",
  "engram.coordinator.settings.update",
  "engram.coordinator.status",
  "engram.memory.settings.update",
  "engram.queue.cancel",
  "engram.queue.list",
  "engram.runs.list",
  "engram.trigger",
  "exec.approval.list",
  "exec.approval.request",
  "exec.approval.resolve",
  "exec.approval.waitDecision",
  "exec.approvals.get",
  "exec.approvals.node.get",
  "exec.approvals.node.set",
  "exec.approvals.set",
  "gateway.identity.get",
  "gateway.restart",
  "health",
  "instructions.get",
  "instructions.limits",
  "instructions.set",
  "last-sentry",
  "logs.tail",
  "models.get",
  "models.list",
  "node.canvas.capability.refresh",
  "node.describe",
  "node.event",
  "node.invoke",
  "node.invoke.result",
  "node.list",
  "node.pair.approve",
  "node.pair.list",
  "node.pair.reject",
  "node.pair.request",
  "node.pair.verify",
  "node.pending.ack",
  "node.pending.drain",
  "node.pending.enqueue",
  "node.pending.pull",
  "node.rename",
  "observe.session.get",
  "observe.sessions.list",
  "poll",
  "project.create",
  "project.delete",
  "project.entities.reconcile",
  "project.entity.created",
  "project.entity.deleted",
  "project.get",
  "project.link",
  "project.links.list",
  "project.list",
  "project.members.list",
  "project.membership.get",
  "project.pin.set",
  "project.unlink",
  "project.update",
  "providers.available",
  "providers.clearAccountDisabled",
  "providers.connect",
  "providers.delete",
  "providers.discover",
  "providers.get",
  "providers.health",
  "providers.list",
  "providers.probe",
  "providers.set",
  "providers.setAccountDisabled",
  "providers.setAccountName",
  "providers.setAccountOrder",
  "providers.setEnabled",
  "providers.setOrder",
  "providers.test",
  "push.test",
  "queue.pause",
  "routing.activate",
  "routing.deactivate",
  "routing.flagships",
  "routing.get",
  "routing.model.setIgnored",
  "routing.providers",
  "routing.session.get",
  "routing.session.set",
  "routing.set",
  "routing.test",
  "secrets.reload",
  "secrets.resolve",
  "send",
  "session_group.get",
  "session_index.archive",
  "session_index.archiveMany",
  "session_index.assignInitial",
  "session_index.context_usage",
  "session_index.counts",
  "session_index.delete",
  "session_index.get",
  "session_index.list",
  "session_index.markRead",
  "session_index.mark_all_read",
  "session_index.pin",
  "session_index.purge",
  "session_index.reconcile",
  "session_index.reindex",
  "session_index.restore",
  "session_index.search",
  "session_index.setCurrentPreview",
  "session_index.setProject",
  "session_index.setProjects",
  "session_index.stats",
  "session_index.unarchive",
  "session_index.unpin",
  "session_index.usage",
  "sessions.abort",
  "sessions.active",
  "sessions.cache_status",
  "sessions.compact",
  "sessions.create",
  "sessions.delete",
  "sessions.get",
  "sessions.list",
  "sessions.messages.open",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "sessions.patch",
  "sessions.preview",
  "sessions.reload",
  "sessions.repoint",
  "sessions.reset",
  "sessions.resolve",
  "sessions.send",
  "sessions.steer",
  "sessions.subscribe",
  "sessions.title.set",
  "sessions.unsubscribe",
  "sessions.usage",
  "sessions.usage.logs",
  "sessions.usage.timeseries",
  "set-sentry",
  "sidebar.chats.list",
  "site.settings.get",
  "site.settings.set",
  "skills.bins",
  "skills.install",
  "skills.status",
  "skills.update",
  "status",
  "surface.presence",
  "system-event",
  "system-presence",
  "system.resources.cleanup.request",
  "system.resources.cpuTestOverride.clear",
  "system.resources.cpuTestOverride.set",
  "system.resources.diskTestOverride.clear",
  "system.resources.diskTestOverride.set",
  "system.resources.events",
  "system.resources.history",
  "system.resources.safeMode.clear",
  "system.resources.status",
  "talk.config",
  "talk.mode",
  "talk.speak",
  "todo.get",
  "tools.catalog",
  "trash.cleanupAbsent",
  "trash.count",
  "trash.list",
  "trash.move",
  "trash.purge",
  "trash.restore",
  "trash.subtree",
  "tts.convert",
  "tts.disable",
  "tts.enable",
  "tts.providers",
  "tts.setProvider",
  "tts.status",
  "ui.prefs.get",
  "ui.prefs.set",
  "update.run",
  "usage.apiKeys",
  "usage.clients",
  "usage.cost",
  "usage.log",
  "usage.status",
  "usage.summary",
  "voice.config.get",
  "voice.config.set",
  "voice.credential.list",
  "voice.credential.remove",
  "voice.credential.upsert",
  "voice.event",
  "voice.provider.listVoices",
  "voice.session.end",
  "voice.session.get",
  "voice.session.prime",
  "voice.session.start",
  "voice.tunnel.ping",
  "voice.tunnel.status",
  "voicewake.get",
  "voicewake.set",
  "wake",
  "web.login.start",
  "web.login.wait",
  "webhook.create",
  "wizard.cancel",
  "wizard.next",
  "wizard.start",
  "wizard.status",
] as const;

/**
 * Built in `server.impl.ts` with runtime dependencies and passed to the ws
 * layer as `extraHandlers`, so they are never in `coreGatewayHandlers`. They
 * reach the frame through BASE_METHODS, which is why the union keeps it.
 */
const WS_LAYER_EXTRA_HANDLERS = [
  "exec.approval.list",
  "exec.approval.request",
  "exec.approval.waitDecision",
  "exec.approval.resolve",
  "secrets.reload",
  "secrets.resolve",
] as const;

describe("the gateway hello frame", () => {
  it("advertises exactly this set", () => {
    // Control: no channel plugin contributes a gateway method in this fixture,
    // so the list above is the whole answer rather than most of it.
    expect(listChannelPlugins().flatMap((plugin) => plugin.gatewayMethods ?? [])).toEqual([]);
    expect([...listGatewayMethods()].sort()).toEqual([...ADVERTISED].sort());
  });

  it("advertises every registered core handler that is not deliberately withheld", () => {
    // The property the derivation exists for: a method that becomes a core
    // handler is in the frame without anyone remembering to list it.
    const advertised = new Set(listGatewayMethods());
    const missing = Object.keys(coreGatewayHandlers).filter(
      (method) => !UNADVERTISED_METHODS.has(method) && !advertised.has(method),
    );
    expect(missing).toEqual([]);
  });

  it("withholds only the four methods argued for, and really withholds them", () => {
    expect([...UNADVERTISED_METHODS].sort()).toEqual([
      "connect",
      "faults.clear",
      "faults.list",
      "faults.set",
    ]);
    const advertised = new Set(listGatewayMethods());
    for (const method of UNADVERTISED_METHODS) {
      // Each is a real, callable handler -- withheld, not absent.
      expect(coreGatewayHandlers[method], method).toBeTypeOf("function");
      expect(advertised.has(method), method).toBe(false);
    }
  });

  it("keeps the six ws-layer extraHandlers in the frame", () => {
    // They answer requests but are not core handlers, so a derivation that
    // replaced BASE_METHODS instead of joining it would drop them.
    const advertised = new Set(listGatewayMethods());
    for (const method of WS_LAYER_EXTRA_HANDLERS) {
      expect(advertised.has(method), method).toBe(true);
      expect(coreGatewayHandlers[method], method).toBeUndefined();
    }
  });
});
