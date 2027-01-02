import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { DamagedSessionRowError, SessionRowUnreadableError } from "../config/sessions/damaged-row.js";
import { resolveAgentMainSessionKey, resolveMainSessionKey } from "../config/sessions/main-session.js";
import { getStoredSessionRowStrict } from "../config/sessions/store.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  CHAT_SETTINGS_DAMAGED_REASON,
  type DamagedChat,
  damagedChatMessage,
  isReplaceableChat,
  readDamagedChat,
} from "../sessions/damaged-chat.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import { buildGatewaySessionStoreScanTargets, resolveSessionStoreAgentId } from "./session-utils.lookup.js";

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

/** `details.reason` of a message refused because its chat could not be read. It is not written into the chat. */
export const CHAT_NOT_READ_REASON = "chat_not_read";

/**
 * Was the chat just loaded answered as one with no row although the store doesn't say so? Then the read failed, and the
 * chat must not start as a new one.
 */
export function chatRowNotRead(loaded: LoadedChat): boolean {
  const { cfg, storePath, canonicalKey } = loaded;
  if (loaded.entry || !storePath || !canonicalKey) {
    return false;
  }
  const keys = cfg
    ? buildGatewaySessionStoreScanTargets({
        cfg,
        key: loaded.requestedKey ?? canonicalKey,
        canonicalKey,
        agentId: resolveSessionStoreAgentId(cfg, canonicalKey),
      })
    : [canonicalKey];
  return keys.some((key) => getStoredSessionRowStrict(storePath, key).state !== "missing");
}

/** The row of a chat just loaded, for a start that takes no row for a new chat. Throws when it could not be read. */
export function entryOfReadChat<Entry>(loaded: LoadedChat & { entry?: Entry }): Entry | undefined {
  if (chatRowNotRead(loaded)) {
    throw new SessionRowUnreadableError();
  }
  return loaded.entry;
}

/** The refusal of a message whose chat could not be read. Nothing was started or changed, so it may be sent again. */
export function chatNotReadRefusal(
  message = "Arc couldn't read this chat just now, so the message wasn't sent. Please send it again.",
) {
  return errorShape(ErrorCodes.UNAVAILABLE, message, { retryable: true, details: { reason: CHAT_NOT_READ_REASON } });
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
  if (error instanceof SessionRowUnreadableError) {
    return chatNotReadRefusal("Arc couldn't read this chat just now, so nothing was changed. Please try again.");
  }
  return error instanceof DamagedSessionRowError
    ? damagedChatRefusal({ replaceable: isReplaceableChat(error.sessionKey, { mainKey: readConfiguredMainKey() }) })
    : undefined;
}
