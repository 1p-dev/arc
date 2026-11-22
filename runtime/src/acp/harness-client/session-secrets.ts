/**
 * Secrets a harness session's own processes are handed that no shape gives away (its adapter's loopback server
 * password, `acp.serverPasswordEnv`), held by Arc session while the session lives, so what the session writes into its
 * chat is masked of them (`agents/tool-result-mask/harness-secrets.ts`). Memory only; never logged or written.
 */

import { resolveGlobalMap } from "../../shared/global-singleton.js";

const held = resolveGlobalMap<string, Set<string>>(Symbol.for("player-one.harness-session-secrets"));

/** Holds `value` as one of `sessionKey`'s secrets; the release forgets it again. No value holds nothing. */
export function holdHarnessSessionSecret(sessionKey: string, value: string | undefined): () => void {
  if (!value) {
    return () => {};
  }
  const values = held.get(sessionKey) ?? new Set<string>();
  values.add(value);
  held.set(sessionKey, values);
  return () => {
    const now = held.get(sessionKey);
    now?.delete(value);
    if (now?.size === 0) {
      held.delete(sessionKey);
    }
  };
}

export function harnessSessionSecrets(sessionKey: string): string[] {
  return [...(held.get(sessionKey) ?? [])];
}
