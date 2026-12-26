import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { DamagedSessionRowError } from "../config/sessions/damaged-row.js";
import { resolveAgentMainSessionKey, resolveMainSessionKey } from "../config/sessions/main-session.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  CHAT_SETTINGS_DAMAGED_REASON,
  type DamagedChat,
  damagedChatMessage,
  isReplaceableChat,
  readDamagedChat,
} from "../sessions/damaged-chat.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";

/** What `loadSessionEntry` answers, as far as a damaged row can be told from it. */
type LoadedChat = {
  cfg?: PlayerOneConfig;
  storePath: string;
  canonicalKey: string;
  entry?: unknown;
  legacyKey?: string;
  requestedKey?: string;
  aliasKeys?: readonly string[];
};

const PHONE_VOICE_REST_RE = /^voice:\+?\d{7,}$/;

function shortKeyForFixedAddress(canonicalKey: string): string | undefined {
  const parsed = parseAgentSessionKey(canonicalKey);
  if (!parsed) {
    return undefined;
  }
  if (parsed.rest === "global:sentry" || PHONE_VOICE_REST_RE.test(parsed.rest)) {
    return parsed.rest;
  }
  return undefined;
}

/** Alias spellings a chat's damaged row may live under alongside its canonical key. */
export function damagedChatAliasKeys(params: {
  cfg?: PlayerOneConfig;
  canonicalKey: string;
  legacyKey?: string;
  requestedKey?: string;
  aliasKeys?: readonly string[];
}): string[] {
  const aliases = new Set<string>();
  if (params.legacyKey?.trim()) {
    aliases.add(params.legacyKey.trim());
  }
  if (params.requestedKey?.trim()) {
    aliases.add(params.requestedKey.trim());
  }
  for (const alias of params.aliasKeys ?? []) {
    if (alias.trim()) {
      aliases.add(alias.trim());
    }
  }
  const shortFixedKey = shortKeyForFixedAddress(params.canonicalKey);
  if (shortFixedKey) {
    aliases.add(shortFixedKey);
  }
  const parsed = parseAgentSessionKey(params.canonicalKey);
  if (parsed && params.cfg) {
    const agentId = normalizeAgentId(parsed.agentId);
    const agentMainKey = resolveAgentMainSessionKey({ cfg: params.cfg, agentId });
    if (params.canonicalKey === agentMainKey) {
      aliases.add(`agent:${agentId}:main`);
    }
    if (params.canonicalKey === resolveMainSessionKey(params.cfg)) {
      aliases.add("main");
    }
  } else if (params.canonicalKey === "agent:main:main") {
    aliases.add("main");
  }
  aliases.delete(params.canonicalKey);
  return [...aliases];
}

/**
 * Is the chat just loaded damaged? A row read under its own key is healthy, so an ordinary chat costs nothing here; only
 * a chat with no row, one answered by an older spelling of its key, or a fixed short-key chat (`voice:<digits>`,
 * `global:sentry`) is checked strictly.
 */
export function damagedChatOf(loaded: LoadedChat): DamagedChat | undefined {
  const shortFixedKey = shortKeyForFixedAddress(loaded.canonicalKey);
  if (loaded.entry && !loaded.legacyKey) {
    return shortFixedKey
      ? readDamagedChat(loaded.storePath, shortFixedKey, { mainKey: loaded.cfg?.session?.mainKey })
      : undefined;
  }
  return readDamagedChat(loaded.storePath, loaded.canonicalKey, {
    aliasKeys: damagedChatAliasKeys(loaded),
    mainKey: loaded.cfg?.session?.mainKey,
  });
}

/** The refusal every method gives for a damaged chat; the web app reads `details`. */
export function damagedChatRefusal(chat: DamagedChat) {
  return errorShape(ErrorCodes.INVALID_REQUEST, damagedChatMessage(chat), {
    details: { reason: CHAT_SETTINGS_DAMAGED_REASON, replaceable: chat.replaceable },
  });
}

/** Refusal when an unauthorized caller attempts to reset a damaged fixed-address chat. */
export function damagedChatResetAuthRefusal(chat: DamagedChat, message: string) {
  return errorShape(ErrorCodes.INVALID_REQUEST, message, {
    details: { reason: CHAT_SETTINGS_DAMAGED_REASON, replaceable: chat.replaceable },
  });
}

function readConfiguredMainKey(): string | undefined {
  try {
    return loadConfig().session?.mainKey;
  } catch {
    return undefined;
  }
}

/** The same refusal for a write the store turned away, or `undefined` for any other error. */
export function damagedRowErrorRefusal(error: unknown) {
  return error instanceof DamagedSessionRowError
    ? damagedChatRefusal({ replaceable: isReplaceableChat(error.sessionKey, { mainKey: readConfiguredMainKey() }) })
    : undefined;
}
