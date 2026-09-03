// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Walking a directory tree, and the filename filter that keeps whole secret
// files out of an archive. `isSecretPath` sits here rather than with the
// workspace packer that calls it: it is a rule about names, not about
// workspaces, and the agent packer applies the same rule.

import { lstatSync, readdirSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { yieldTick } from "./pack-types.js";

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

/** Async version of walkFiles — yields to the event loop every N files. */
export async function* walkFilesAsync(
  root: string,
  yieldEvery = 50,
): AsyncGenerator<{ absPath: string; relPath: string }> {
  const stack: string[] = [root];
  let count = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = await lstat(abs);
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
        count++;
        if (count % yieldEvery === 0) {
          await yieldTick();
        }
      }
    }
  }
}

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
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === ".npmrc" ||
    base === ".git-credentials" ||
    base === ".netrc"
  );
}
