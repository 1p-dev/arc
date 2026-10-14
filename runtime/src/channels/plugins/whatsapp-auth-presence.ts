import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveOAuthDir } from "../../config/paths.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../../routing/session-key.js";
import { isRecord, resolveUserPath } from "../../utils.js";
import type { ChannelAuthPresenceProbe } from "./channel-auth-presence.js";

const WHATSAPP_CREDS_FILE = "creds.json";

/**
 * A linked WhatsApp device writes `creds.json` into its auth dir. An empty or
 * single-byte file is a torn write, not a login, which is why size is checked.
 */
function hasWebCredsSync(authDir: string): boolean {
  try {
    const stats = fs.statSync(path.join(authDir, WHATSAPP_CREDS_FILE));
    return stats.isFile() && stats.size > 1;
  } catch {
    return false;
  }
}

/**
 * Every directory that could hold WhatsApp creds: the legacy OAuth root, the default
 * account dir, each configured account's dir (honouring an `authDir` override), and
 * any account dir left on disk that config no longer mentions.
 */
function listWhatsAppAuthDirs(cfg: PlayerOneConfig): string[] {
  const oauthDir = resolveOAuthDir();
  const whatsappDir = path.join(oauthDir, "whatsapp");
  // The legacy layout kept creds directly in the OAuth root.
  const authDirs = new Set<string>([oauthDir, path.join(whatsappDir, DEFAULT_ACCOUNT_ID)]);

  const accounts = cfg.channels?.whatsapp?.accounts;
  if (isRecord(accounts)) {
    for (const [key, account] of Object.entries(accounts)) {
      if (!key) {
        continue;
      }
      const configuredDir = isRecord(account) ? account.authDir : undefined;
      if (typeof configuredDir === "string" && configuredDir.trim()) {
        authDirs.add(resolveUserPath(configuredDir.trim()));
        continue;
      }
      authDirs.add(path.join(whatsappDir, normalizeAccountId(key)));
    }
  }

  try {
    for (const entry of fs.readdirSync(whatsappDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        authDirs.add(path.join(whatsappDir, entry.name));
      }
    }
  } catch {
    // No WhatsApp state dir yet.
  }

  return [...authDirs];
}

export const whatsappAuthPresenceProbe: ChannelAuthPresenceProbe = {
  id: "whatsapp",
  hasAuth: (cfg) => listWhatsAppAuthDirs(cfg).some((authDir) => hasWebCredsSync(authDir)),
};
