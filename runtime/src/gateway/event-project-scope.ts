/**
 * The registry's project scope for events, beside the methods' (`method-project-scope.ts`): every event the gateway
 * broadcasts declares what it is to an app, once (Frank, 24 Nov 2026; a minimal set).
 *
 * - `chat`: it is about one chat and names it (`sessionKey`). An app hears it only for a chat filed in the project its
 *   connection currently holds, as the stores hold it now, so a chat moved to another project stops reaching the app.
 * - `ambient`: it carries no data of the instance (a tick, a shutdown notice). Every app hears it.
 * - `instance`: it is about the whole instance (a sent message's preview and recipient, who is present, the health,
 *   the teams, the config, the nodes and devices). No app hears it.
 *
 * An event that declares nothing is withheld from an app, as a method that declares nothing is refused, so a new event
 * is safe by default. `event-project-scope.test.ts` fails when an advertised event has no declaration.
 */

export type EventProjectScope = "chat" | "ambient" | "instance";

const CHAT_EVENTS = [
  "agent",
  "chat",
  "chat.queue",
  "chat.side_result",
  "session.message",
  "session.tool",
  "session.participants.changed",
  "ui.cards.changed",
  "panels.changed",
  "sessions.changed",
  "arc.changed",
] as const;

const AMBIENT_EVENTS = ["tick", "shutdown"] as const;

const INSTANCE_EVENTS = [
  "connect.challenge",
  "chat.queue.held.changed",
  "contacts.changed",
  "contacts.modes.changed",
  "apps.changed",
  "shares.changed",
  "voice.config.changed",
  "voice.dictation.event",
  "teams.changed",
  "presence",
  "talk.mode",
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
  "instance.overview.changed",
  "ui.prefs.updated",
  "updates.status.changed",
  "platform.upgrade.changed",
  "notification.web.alert",
  "projects.updated",
  "config.changed",
  "cooldowns.changed",
  "apikeys.changed",
] as const;

const DECLARED = new Map<string, EventProjectScope>([
  ...CHAT_EVENTS.map((event) => [event, "chat"] as const),
  ...AMBIENT_EVENTS.map((event) => [event, "ambient"] as const),
  ...INSTANCE_EVENTS.map((event) => [event, "instance"] as const),
]);

/** The event's declared project scope, or undefined when it declares none. */
export function eventProjectScopeOf(event: string): EventProjectScope | undefined {
  return DECLARED.get(event);
}

/** Every event named in the declarations, for the test that holds them to the advertised list. */
export function listDeclaredEvents(): string[] {
  return [...DECLARED.keys()];
}
