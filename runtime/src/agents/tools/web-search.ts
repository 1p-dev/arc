import type { PlayerOneConfig } from "../../config/config.js";
import { resolveBundledWebSearchPluginId } from "../../plugins/bundled-web-search-provider-ids.js";
import type { RuntimeWebSearchMetadata } from "../../secrets/runtime-web-tools.types.js";
import { createWebPictures, mapLimited, WEB_PICTURE_LIMITS, type WebPictures } from "../../web-pictures/store.js";
import { resolveWebSearchDefinition, resolveWebSearchProviderId } from "../../web-search/runtime.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";
import { SEARCH_CACHE } from "./web-search-provider-common.js";

/** The picture handles a search result may carry, and what each is to the result. */
const RESULT_PICTURES = [
  ["thumbnail", "thumbnail"],
  ["logo", "logo"],
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function handleSource(value: unknown): string | null {
  return isPlainObject(value) && typeof value.src === "string" ? value.src : null;
}

/**
 * The search answer with every picture a card can draw: each result's
 * `thumbnail` and `logo` (Brave's proxied copies, which refuse a browser)
 * fetched by the runtime and swapped for this instance's own address, and a
 * picture that would not fetch taken out rather than handed on dead. When the
 * store cannot hand out addresses (no public origin), the answer is as the
 * provider gave it. The provider's cached answer is never changed in place.
 */
export async function keepSearchPictures(
  payload: Record<string, unknown>,
  pictures: WebPictures,
): Promise<Record<string, unknown>> {
  if (!Array.isArray(payload.results) || !pictures.active()) {
    return payload;
  }
  const jobs: Array<{ index: number; key: string; role: "thumbnail" | "logo"; source: string }> = [];
  payload.results.forEach((result, index) => {
    if (!isPlainObject(result)) {
      return;
    }
    for (const [key, role] of RESULT_PICTURES) {
      const source = handleSource(result[key]);
      if (source !== null || result[key] !== undefined) {
        jobs.push({ index, key, role, source: source ?? "" });
      }
    }
  });
  if (jobs.length === 0) {
    return payload;
  }
  const kept = await mapLimited(jobs, WEB_PICTURE_LIMITS.concurrency, (job) =>
    job.source ? pictures.keep(job.source, { role: job.role }) : Promise.resolve(null),
  );
  const results = payload.results.map((result) => (isPlainObject(result) ? { ...result } : result));
  jobs.forEach((job, n) => {
    const result = results[job.index] as Record<string, unknown>;
    const handle = kept[n];
    if (handle) {
      result[job.key] = handle;
    } else {
      delete result[job.key];
    }
  });
  return { ...payload, results };
}

export function createWebSearchTool(options?: {
  config?: PlayerOneConfig;
  sandboxed?: boolean;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  /** The turn's picture store, shared with web_fetch; one of its own otherwise. */
  pictures?: WebPictures;
  /** A search provider named on purpose: the only one tried, with no fallback. Absent: the Web Search lists decide. */
  providerId?: string;
}): AnyAgentTool | null {
  const runtimeProviderId = options?.runtimeWebSearch?.providerConfigured;
  const resolved = resolveWebSearchDefinition({
    ...options,
    preferRuntimeProviders: Boolean(runtimeProviderId) && !resolveBundledWebSearchPluginId(runtimeProviderId),
  });
  if (!resolved) {
    return null;
  }
  const pictures = options?.pictures ?? createWebPictures();

  return {
    label: "Web Search",
    name: "web_search",
    description: resolved.definition.description,
    parameters: resolved.definition.parameters,
    execute: async (_toolCallId, args) =>
      jsonResult(
        await keepSearchPictures(await resolved.definition.execute(args as Record<string, unknown>), pictures),
      ),
  };
}

export const __testing = {
  SEARCH_CACHE,
  resolveSearchProvider: () => resolveWebSearchProviderId({}),
};
