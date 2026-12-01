// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Walking a directory tree, and the filename filter that keeps whole secret
// files out of an archive. `isSecretPath` sits here rather than with the
// workspace packer that calls it: it is a rule about names, not about
// workspaces, and the agent packer applies the same rule.

import { lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { openFolder, walkFolder } from "./verified-walk.js";
import type { ZipPartWriter } from "./zip-stream.js";

// ---------------------------------------------------------------------------
// Utility: recursively walk a directory, yielding files relative to root
// ---------------------------------------------------------------------------

export function* walkFiles(root: string): Generator<{ absPath: string; relPath: string }> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        yield { absPath: abs, relPath: relative(root, abs).split("\\").join("/") };
      }
    }
  }
}

/**
 * Async version of walkFiles, which never follows a link: each folder is
 * opened without following one and checked to be the folder that was listed
 * before it is read (`verified-walk.ts`), so a folder swapped for a link
 * while the walk runs is left out rather than followed into another tree.
 * The root itself may be a link, as before.
 */
export async function* walkFilesAsync(root: string): AsyncGenerator<{ absPath: string; relPath: string }> {
  const folder = await openFolder(root, null);
  if (!folder) {
    return;
  }
  try {
    for await (const file of walkFolder(folder, { openFiles: false })) {
      yield { absPath: join(root, ...file.relPath.split("/")), relPath: file.relPath };
    }
  } finally {
    await folder.handle.close();
  }
}

/**
 * Credential files known by name. Many are INI, TOML or YAML, which only the
 * token scan reads (it redacts nothing but JSON by key), and some are binary
 * key stores, which the scan skips; so they are kept out by name instead,
 * wherever they appear: a copy of the runtime's own credential store in a
 * workspace is still a credential store. Besides the common tools' files,
 * every credential or token store the runtime and its bundled channels write
 * is named here (found in their code, 2026-10-01): a new one joins this list.
 */
const SECRET_FILE_NAMES = new Set([
  // Common tools' credentials.
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".npmrc",
  ".git-credentials",
  ".netrc",
  "_netrc",
  ".pgpass",
  ".pypirc",
  ".s3cfg",
  ".boto",
  ".htpasswd",
  ".dockercfg",
  "rclone.conf",
  "kubeconfig",
  // A bare credentials file (`~/.aws/credentials`), Yarn's auth token, cloud CLIs' token caches.
  "credentials",
  ".credentials",
  ".yarnrc.yml",
  "access_tokens.db",
  "credentials.db",
  // The runtime's own stores (agents/auth-profiles, config/paths, gateway, voice, vault, node host).
  "auth-profiles.json",
  "auth.json",
  "oauth.json",
  "gateway-cli-token",
  "cloud-ollama-api-key",
  "voice-credentials.json",
  "keyring.json",
  "device-auth.json",
  "node.json",
  // CLIs the runtime signs in (`~/.minimax`), and the channels it bundles (WhatsApp, Matrix, Copilot).
  "oauth_creds.json",
  "creds.json",
  "creds.json.bak",
  "recovery-key.json",
  "crypto-idb-snapshot.json",
  "github-copilot.token.json",
]);
/** Key stores, private keys and tokens by extension; the binary ones are not scanned. */
const SECRET_FILE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk", ".token"];
/** Credential files whose name is only secret in their own folder. */
const SECRET_FILE_PATHS = [
  ".docker/config.json",
  ".kube/config",
  "gh/hosts.yml",
  "clawhub/config.json",
  // Azure CLI's token cache, Wrangler's and Fly's sign-ins.
  ".azure/accesstokens.json",
  ".wrangler/config/default.toml",
  ".fly/config.yml",
  // The gateway's device keypair and the A2A identity's private key.
  "identity/device.json",
  "a2a/identity.json",
  // Device and node pairings, sign-in sessions and their tokens.
  "devices/pending.json",
  "devices/paired.json",
  "devices/revoked.json",
  "devices/bootstrap.json",
  "devices/auth-sessions.json",
  // The platform half of a session signed in with Player One: live refresh tokens.
  "devices/platform-sessions.json",
  // The password users' roster: scrypt records, which can be attacked offline.
  "devices/auth-users.json",
  "devices/companion-keys.json",
  "devices/device-codes.json",
  // The phone apps' notification tokens, each bound to a pairing that does not travel either.
  "devices/push-registrations.json",
  // The iPhones' PushKit VoIP tokens (incoming calls), bound to the same pairings.
  "devices/push-voip-tokens.json",
  "nodes/pending.json",
  "nodes/paired.json",
  "nodes/revoked.json",
];
/** Folders whose whole content is credentials, wherever they appear. */
const SECRET_FOLDER_NAMES = new Set([
  "credentials",
  ".credentials",
  "service-credentials",
  "vault-keys",
  // The retired runtime principals' tree: homes holding projected Codex
  // sign-ins and the principals' SSH keys, still on older volumes.
  "runtime-principals",
]);

/** A channel's allow-list sits in the credentials folder but is access policy, not a secret (census). */
function isAllowList(base: string): boolean {
  return base.endsWith("-allowfrom.json");
}

/**
 * True when a file's name or path says it is a credential store. Inside a
 * vendored package (anything under `node_modules`) only the file's own name
 * and the known store paths count, never a folder's name: packages name
 * source folders `credentials/` (Firebase's `core/credentials/phone.d.ts`).
 */
export function isSecretPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const segments = lower.split("/");
  const base = segments.at(-1) ?? lower;
  const folders = segments.slice(0, -1);
  const vendored = folders.includes("node_modules");
  const folderNamed =
    !vendored &&
    (lower.includes("/credentials") ||
      lower.includes("/.credentials") ||
      (folders.some((segment) => SECRET_FOLDER_NAMES.has(segment)) && !isAllowList(base)));
  return (
    folderNamed ||
    lower.endsWith(".env") ||
    base.startsWith(".env") || // .env.local, .env.production, ...
    lower.endsWith("credentials.json") ||
    (base.startsWith("credentials-") && base.endsWith(".json")) || // Matrix and Zalo accounts
    base.endsWith("-pairing.json") || // a channel's pairing requests
    base.startsWith("msal_token_cache.") || // the Microsoft identity library's token cache (Azure CLI)
    lower.endsWith("secrets.json") ||
    SECRET_FILE_NAMES.has(base) ||
    SECRET_FILE_EXTENSIONS.some((extension) => base.endsWith(extension)) ||
    SECRET_FILE_PATHS.some((path) => lower === path || lower.endsWith(`/${path}`))
  );
}

/**
 * True when a backup without secrets leaves a file out for its name
 * (`isSecretPath`), noting it on the writer so the export lists it as left
 * out, with why. False when it is carried.
 */
export function leftOutAsSecret(
  ctx: { writer: ZipPartWriter; includeSecrets: boolean },
  relPath: string,
  archivePath: string,
): boolean {
  if (ctx.includeSecrets || !isSecretPath(relPath)) {
    return false;
  }
  ctx.writer.noteLeftOut(
    archivePath,
    "Its name is a credential store's: it travels only in a backup with secrets.",
    true,
  );
  return true;
}
