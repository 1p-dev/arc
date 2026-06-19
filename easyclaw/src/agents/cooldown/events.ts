import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("cooldown");

/**
 * Provider-cooldown events. One sink, set by the gateway at boot and wired to a
 * `dropIfSlow` client broadcast (mirrors the Model Router event sink). Unset
 * sink = log-only; the cooldown store never depends on a listener being present.
 *
 * Events fire on a genuine STATE TRANSITION only (a provider newly cooled, the
 * window changed, or a cooldown lifted) -- not on every re-confirmation -- so a
 * provider being hammered cannot produce a stream of duplicate toasts or
 * broadcasts. The payload is tiny (one provider's state), never the whole table,
 * and carries data already in hand: emitting triggers no DB scan and no usage
 * call.
 */

export type CooldownEvent =
  | {
      type: "cooldown.set";
      providerId: string;
      /** epoch ms when the cooldown ends. */
      until: number;
      reason: string;
      scope: string;
    }
  | { type: "cooldown.cleared"; providerId: string };

type CooldownEventSink = (event: CooldownEvent) => void;

let eventSink: CooldownEventSink | null = null;

export function setCooldownEventSink(sink: CooldownEventSink | null): void {
  eventSink = sink;
}

export function emitCooldownEvent(event: CooldownEvent): void {
  log.info(`${event.type} ${event.providerId}`);
  try {
    eventSink?.(event);
  } catch (err) {
    log.warn(`cooldown event sink threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}
