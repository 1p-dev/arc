import type { MessageOrigin } from "../sessions/message-origin.js";

/**
 * Partitioning class for session system events:
 * - `"inside"`: unset (gateway-generated session notices) or `"operator"`.
 * - `"outside"`: any non-operator origin (`"api"`, `"hook"`, `"cron"`, `"contact"`, etc.).
 */
export type SystemEventOriginClass = "inside" | "outside";

export function resolveSystemEventOriginClass(origin: MessageOrigin | undefined): SystemEventOriginClass {
  return origin === undefined || origin === "operator" ? "inside" : "outside";
}
