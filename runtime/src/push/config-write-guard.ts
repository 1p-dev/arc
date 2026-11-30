/**
 * Where phone notifications go, and what they may say, is the operator's, never an agent's choice.
 *
 * Every key under `gateway.push` decides one or the other: a relay's base URL (`apns.relay`, `fcm.relay`) receives
 * every notification this instance sends and the instance's relay token with it, and `allowPreviews` puts the first
 * line of a reply or a question on a lock screen and through Apple's and Google's servers. So the whole section is
 * the operator's, keys added later included. An agent reaches the config through `site_admin` and the config RPCs; a
 * write from either that sets, changes or removes any of it is refused, and the operator's own write is not. The
 * environment names that do the same (`PLAYER_ONE_APNS_*`, `PLAYER_ONE_FCM_*`, `PLAYER_ONE_PUSH_*`) are the host's
 * alone: a config's env block cannot set them (`isOutboundTrustEnvVarName` in `infra/host-env-security.ts`). By value
 * and pure, so both writers ask the same question (as `gateway/control-ui-agent-write-guard.ts` does).
 */

import { isDeepStrictEqual } from "node:util";
import { ownField } from "../signed-requests/mcp-auth.js";

function pushSection(config: unknown): unknown {
  return ownField(ownField(config, "gateway"), "push");
}

function ownKeys(value: unknown): string[] {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

/** The `gateway.push` paths an agent's write would change, one per key of the section. Empty when there are none. */
export function changedOperatorOnlyPushPaths(before: unknown, after: unknown): string[] {
  const was = pushSection(before);
  const will = pushSection(after);
  const keys = [...new Set([...ownKeys(was), ...ownKeys(will)])].toSorted();
  return keys
    .filter((key) => !isDeepStrictEqual(ownField(was, key) ?? null, ownField(will, key) ?? null))
    .map((key) => `gateway.push.${key}`);
}

export const PUSH_AGENT_WRITE_REFUSAL =
  "where phone notifications are sent (gateway.push.apns.relay, gateway.push.fcm.relay) and whether they may quote a message (gateway.push.allowPreviews) are the operator's to change (the config file, or the host's environment); an agent cannot set, change or remove anything under gateway.push";
