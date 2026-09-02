import type { SessionEntry } from "../../config/sessions/types.js";
import { setAbortMemory } from "./abort-primitives.js";

let sessionStoreRuntimePromise: Promise<
  typeof import("../../config/sessions/store.runtime.js")
> | null = null;

function loadSessionStoreRuntime() {
  sessionStoreRuntimePromise ??= import("../../config/sessions/store.runtime.js");
  return sessionStoreRuntimePromise;
}

export async function applySessionHints(params: {
  baseBody: string;
  abortedLastRun: boolean;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  abortKey?: string;
}): Promise<string> {
  let prefixedBodyBase = params.baseBody;
  const abortedHint = params.abortedLastRun
    ? "Note: The previous agent run was aborted by the user. Resume carefully or ask for clarification."
    : "";
  if (abortedHint) {
    prefixedBodyBase = `${abortedHint}\n\n${prefixedBodyBase}`;
    if (params.sessionEntry && params.sessionStore && params.sessionKey) {
      params.sessionEntry.abortedLastRun = false;
      params.sessionEntry.updatedAt = Date.now();
      params.sessionStore[params.sessionKey] = params.sessionEntry;
      if (params.storePath) {
        const sessionKey = params.sessionKey;
        const sessionEntry = params.sessionEntry;
        // Point write (merge-aware) via the runtime seam (dynamic import avoids a
        // static cycle) instead of a whole-store read-modify-write.
        const { mutateSessionStoreEntry } = await loadSessionStoreRuntime();
        await mutateSessionStoreEntry({
          storePath: params.storePath,
          sessionKey,
          mutate: (existing) => ({
            ...(existing ?? sessionEntry),
            abortedLastRun: false,
            updatedAt: Date.now(),
          }),
        });
      }
    } else if (params.abortKey) {
      setAbortMemory(params.abortKey, false);
    }
  }

  return prefixedBodyBase;
}
