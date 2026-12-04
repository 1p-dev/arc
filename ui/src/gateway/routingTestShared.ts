import { getModelCatalogRevision } from "./modelCatalogRevision";

/**
 * One `routing.test` read per route context per model-choice revision, shared
 * by every reader in the tab.
 *
 * Each `ChatModelProvider` (the main chat, the artefact workspace, the site
 * assistant) asks for the installation default with the same empty context,
 * and every one of them re-asked on each revision bump. A route resolution
 * loads the accounts store several times over on the runtime (whole-scan audit
 * row 3, 1 Dec 2026), so the tab now asks once and the readers share the
 * answer. A failed or refused read is not kept, so the next bump asks again.
 */
type RoutingTestResponse = { ok: boolean; payload?: unknown };

interface RoutingTestGateway {
  request(method: string, params?: Record<string, unknown>): Promise<RoutingTestResponse>;
}

interface Entry {
  revision: number;
  promise: Promise<RoutingTestResponse>;
}

const entriesByGateway = new WeakMap<object, Map<string, Entry>>();

/** The route for `context` at the current revision, asked at most once. */
export function readRoutingTest(
  gw: RoutingTestGateway,
  context: Record<string, unknown>,
): Promise<RoutingTestResponse> {
  let entries = entriesByGateway.get(gw);
  if (!entries) {
    entries = new Map();
    entriesByGateway.set(gw, entries);
  }
  const key = JSON.stringify(context);
  const revision = getModelCatalogRevision();
  const existing = entries.get(key);
  if (existing && existing.revision === revision) return existing.promise;
  const promise = gw.request("routing.test", { context }).then(
    (res) => {
      if (!res.ok && entries.get(key)?.promise === promise) entries.delete(key);
      return res;
    },
    (error: unknown) => {
      if (entries.get(key)?.promise === promise) entries.delete(key);
      throw error;
    },
  );
  entries.set(key, { revision, promise });
  return promise;
}
