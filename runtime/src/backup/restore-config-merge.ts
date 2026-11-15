// How a full restore's staged config keys join the live config.
//
// The `instance` part carries every top-level config key no packer owns,
// redacted unless secrets were ticked. On the target each carried key replaces
// the live one, with three exceptions that keep the target's own values:
//
//   - `agents.list`, which the agent applier already wrote live;
//   - every instance-bound path (the canon's list, e.g. `gateway.*`), which
//     belongs to this instance and never to a backup, even nested inside a
//     carried key;
//   - a redacted secret (`SECRET_SENTINEL`, wherever it sits: a whole key, a
//     nested value or an array item), which keeps the live value where there
//     is one and is otherwise dropped. The sentinel is never written.
//
// Idempotent: merging the same staged keys twice gives the same config, which
// is what lets the boot step repeat the merge after a crash.

import { isInstanceBoundConfigPath } from "../canon/instance-bound-config.js";
import { stripRetiredMediaKeys } from "../config/retired-media-keys.js";
import { stripRetiredMemorySearchKeys } from "../config/retired-memory-search-keys.js";
import { stripRetiredProviderKeys } from "../config/retired-provider-keys.js";
import { stripRetiredVoiceKeys } from "../config/retired-voice-keys.js";
import { stripRetiredWebSearchKeys } from "../config/retired-web-search-keys.js";
import { SECRET_SENTINEL } from "./redact.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Keys that would reach an object's prototype; never merged, at any depth. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * `staged` with every redacted value replaced by the live one, or dropped
 * (undefined) when the live config has none. An array holding a redacted item
 * keeps the live array whole, or loses its redacted items when there is none:
 * matching items by position would pair a secret with the wrong neighbour.
 */
export function dropRedactedValues(staged: unknown, live: unknown): unknown {
  if (staged === SECRET_SENTINEL) {
    return live === SECRET_SENTINEL ? undefined : live;
  }
  if (Array.isArray(staged)) {
    if (staged.includes(SECRET_SENTINEL)) {
      return Array.isArray(live) ? live : staged.filter((item) => item !== SECRET_SENTINEL);
    }
    return staged.map((item) => dropRedactedValues(item, undefined));
  }
  if (!isRecord(staged)) {
    return staged;
  }
  const liveRecord = isRecord(live) ? live : {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(staged)) {
    if (PROTOTYPE_KEYS.has(key)) {
      continue;
    }
    const kept = dropRedactedValues(value, Object.hasOwn(liveRecord, key) ? liveRecord[key] : undefined);
    if (kept !== undefined) {
      out[key] = kept;
    }
  }
  return out;
}

/**
 * Returns `staged` with every instance-bound path under `path` put back to
 * the live value (or removed when the live config has none).
 */
function keepInstanceBoundPaths(path: string, staged: unknown, live: unknown): unknown {
  if (isInstanceBoundConfigPath(path)) {
    return live;
  }
  if (!isRecord(staged)) {
    // A carried scalar or array replaces the live value whole.
    return staged;
  }
  const liveRecord = isRecord(live) ? live : {};
  const out: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(staged), ...Object.keys(liveRecord)])) {
    if (PROTOTYPE_KEYS.has(key)) {
      continue;
    }
    const childPath = `${path}.${key}`;
    const bound = isInstanceBoundConfigPath(childPath);
    if (!Object.hasOwn(staged, key) && !bound) {
      continue;
    }
    const liveValue = Object.hasOwn(liveRecord, key) ? liveRecord[key] : undefined;
    const value = bound ? liveValue : keepInstanceBoundPaths(childPath, staged[key], liveValue);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Merges staged top-level config keys into `live`, in place. */
export function mergeStagedConfigKeys(
  live: Record<string, unknown>,
  staged: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    if (PROTOTYPE_KEYS.has(key) || isInstanceBoundConfigPath(key) || !Object.hasOwn(staged, key)) {
      continue;
    }
    const liveValue = Object.hasOwn(live, key) ? live[key] : undefined;
    let value = dropRedactedValues(staged[key], liveValue);
    value = keepInstanceBoundPaths(key, value, liveValue);
    if (key === "agents") {
      const liveAgents = isRecord(live.agents) ? live.agents : {};
      const merged: Record<string, unknown> = isRecord(value) ? { ...value } : {};
      delete merged.list;
      if (liveAgents.list !== undefined) {
        merged.list = liveAgents.list;
      }
      // An archive an older build wrote may carry memory search's retired key
      // settings: a stale key is dropped, never written back (one-provider-connection).
      // The rest of `memorySearch` is kept: this build accepts it on load, and the boot
      // that follows the restore carries its embedding model and removes it.
      if (isRecord(merged.defaults)) {
        stripRetiredMemorySearchKeys(merged.defaults.memorySearch);
      }
      // The one-pick model settings an archive from before 4.0.29 holds (`judgementModel`, `pdfModel`) are kept: they
      // are a choice, not a key. This build accepts them on load, and the boot that follows the restore carries each
      // into its kind's list and then removes it, as it does for an upgraded instance (config/retired-one-pick-keys.ts).
      value = merged;
    }
    if (key === "tools" || key === "plugins") {
      // An older build's archive may carry web search's retired key and
      // endpoint settings (tools.web, a search plugin's webSearch), which the
      // strict schema now refuses: they are dropped. `value` is the merge's own
      // copy, so the archive is never changed.
      stripRetiredWebSearchKeys({ [key]: value }, key);
    }
    if (key === "tools" || key === "models") {
      // Likewise media understanding's and image generation's retired endpoint
      // and header settings (tools.media, models.providers.*.imageBaseUrl).
      stripRetiredMediaKeys({ [key]: value }, key);
    }
    if (key === "messages" || key === "channels" || key === "talk" || key === "plugins") {
      // Likewise voice's retired key and endpoint settings (messages.tts, Discord's
      // voice, talk, the telephony plugin's speech and Realtime keys).
      stripRetiredVoiceKeys({ [key]: value }, key);
    }
    if (key === "models" || key === "plugins" || key === "skills") {
      // Likewise chat's inline provider keys and the LanceDB memory's, the LLM
      // task tool's and the retired skills' own settings (phase 7).
      stripRetiredProviderKeys({ [key]: value }, key);
    }
    if (value === undefined) {
      delete live[key];
    } else {
      live[key] = value;
    }
  }
}
