// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Walking a directory tree, and the filename filter that keeps whole secret
// files out of an archive. `isSecretPath` sits here rather than with the
// workspace packer that calls it: it is a rule about names, not about
// workspaces, and the agent packer applies the same rule.

import { lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { openFolder, walkFolder } from "./verified-walk.js";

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
 * key stores, which the scan skips; so they are kept out by name instead.
 */
const SECRET_FILE_NAMES = new Set([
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
  "recovery-key.json",
]);
/** Key stores and private keys by extension; the binary ones are not scanned. */
const SECRET_FILE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk"];
/** Credential files whose name is only secret in their tool's own folder. */
const SECRET_FILE_PATHS = [".docker/config.json", ".kube/config", "gh/hosts.yml"];

export function isSecretPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  return (
    lower.endsWith(".env") ||
    base.startsWith(".env") || // .env.local, .env.production, ...
    lower.includes("/credentials") ||
    lower.includes("/.credentials") ||
    lower.endsWith("credentials.json") ||
    lower.endsWith("secrets.json") ||
    SECRET_FILE_NAMES.has(base) ||
    SECRET_FILE_EXTENSIONS.some((extension) => base.endsWith(extension)) ||
    SECRET_FILE_PATHS.some((path) => lower === path || lower.endsWith(`/${path}`))
  );
}
