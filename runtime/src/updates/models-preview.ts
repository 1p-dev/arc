/**
 * In-memory verified preview of a pending model list update (`updates.previewModels`).
 *
 * Security & side-effect invariants:
 * - Writes NOTHING to disk and never swaps `currentCatalogue()`.
 * - Verifies exact `sha256` of `models/index.json` against the signed `latest.json`
 *   pointer, verifies the Ed25519 signature (`index.json.sig`), enforces the URL
 *   host allowlist on both the index and every changed provider file, and checks
 *   every provider file's `sha256` through `verifyCatalogue`.
 * - Only downloads provider files whose `sha256` differs from the catalogue in hand.
 * - Retired model entries carry the same-account / higher-cost metadata needed so
 *   the Review dialog describes retirements accurately.
 */

import type { KeyObject } from "node:crypto";
import { verifyCatalogue, verifyCatalogueIndexSignature } from "../catalog/catalogue-cache.js";
import {
  blendedPricePerMillion,
  type CuratedModel,
  readPublishedIndex,
  sha256Hex,
} from "../catalog/catalogue-format.js";
import type { CatalogueSnapshot } from "../catalog/catalogue-holder.js";
import { seedCharsPerToken } from "../sessions/tokenizer-calibration.js";
import {
  fetchFeedResource,
  type LatestModelsPointer,
  MAX_CATALOGUE_FILE_BYTES,
  MAX_SIGNATURE_BYTES,
  validateFeedTargetUrl,
} from "./latest-feed.js";

export interface ModelsPreviewAddedItem {
  provider: string;
  id: string;
  name: string;
  releasedAt: string | null;
  tagline: string | null;
  hasAccount: boolean;
}

export interface ModelsPreviewUpdatedItem {
  provider: string;
  id: string;
  name: string;
  changes: string[];
  hasAccount: boolean;
}

export interface ModelsPreviewRetiredItem {
  provider: string;
  id: string;
  name: string;
  hasAccount: boolean;
  /** Successor model id on the same provider, or null when withdrawn with no replacement. */
  successorId: string | null;
  /** Successor display name on the same provider, or null when withdrawn with no replacement. */
  successorName: string | null;
  /** Pinned chats move only within the same account, never across providers or onto a billed fallback. */
  sameAccountOnly: true;
  /** True when the successor's tokenizer-adjusted effective cost per text is strictly higher than the retired model's. */
  costsMore: boolean;
  /** True: chats whose account does not offer the successor stop and ask what to pick. */
  stopsIfUnavailableOnAccount: true;
}

export interface ModelsPreviewNewsItem {
  revision: number;
  text: string;
}

export interface ModelsPreviewResult {
  upToDate: boolean;
  /** Real date of the currently active model list (ISO string), or null when unavailable. */
  currentModelsDate: string | null;
  /** Real date of the pending published model list (ISO string), or null when unavailable. */
  availableModelsDate: string | null;
  /** Internal diagnostic revisions (UI displays dates, never raw revision numbers). */
  currentRevision: number;
  availableRevision: number;
  summary: string | null;
  added: ModelsPreviewAddedItem[];
  updated: ModelsPreviewUpdatedItem[];
  retired: ModelsPreviewRetiredItem[];
  news: ModelsPreviewNewsItem[];
}

function modelCostsDiffer(before: CuratedModel, after: CuratedModel): boolean {
  return JSON.stringify(before.cost ?? null) !== JSON.stringify(after.cost ?? null);
}

function describeRowChanges(before: CuratedModel, after: CuratedModel): string[] {
  const changes: string[] = [];
  if (modelCostsDiffer(before, after)) {
    changes.push("pricing");
  }
  if (before.contextWindow !== after.contextWindow || before.maxTokens !== after.maxTokens) {
    changes.push("context limits");
  }
  if (JSON.stringify(before.capabilities ?? null) !== JSON.stringify(after.capabilities ?? null)) {
    changes.push("capabilities");
  }
  if (JSON.stringify(before.effort ?? null) !== JSON.stringify(after.effort ?? null)) {
    changes.push("effort levels");
  }
  if (Boolean(before.recommended) !== Boolean(after.recommended)) {
    changes.push("recommended default");
  }
  if (before.retiresOn !== after.retiresOn) {
    changes.push("retirement date");
  }
  if (before.name !== after.name || before.tagline !== after.tagline) {
    changes.push("details");
  }
  return changes;
}

const KNOWN_TOKENIZER_FAMILIES = ["anthropic-pre-4.7", "anthropic-4.7+", "openai-o200k", "typesafe"] as const;

function canonicalTokenizerFamily(raw: string | undefined): string {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (!trimmed) {
    return "";
  }
  for (const family of KNOWN_TOKENIZER_FAMILIES) {
    if (trimmed === family || trimmed.endsWith(`-${family}`)) {
      return family;
    }
  }
  return trimmed;
}

function effectiveBlendedCostPerChar(model: CuratedModel): number | null {
  if (!model.cost) {
    return null;
  }
  const blended = blendedPricePerMillion(model.cost);
  const ratio = seedCharsPerToken(canonicalTokenizerFamily(model.tokenizerFamily));
  return ratio > 0 ? blended / ratio : blended;
}

function successorCostsMore(retired: CuratedModel, successor: CuratedModel | undefined): boolean {
  if (!retired.cost || !successor?.cost) {
    return false;
  }
  const retiredPerChar = effectiveBlendedCostPerChar(retired);
  const successorPerChar = effectiveBlendedCostPerChar(successor);
  if (retiredPerChar !== null && successorPerChar !== null) {
    return successorPerChar > retiredPerChar;
  }
  return blendedPricePerMillion(successor.cost) > blendedPricePerMillion(retired.cost);
}

function resolveSuccessorId(superseded: Readonly<Record<string, string>>, retiredId: string): string | null {
  if (Object.hasOwn(superseded, retiredId)) {
    return superseded[retiredId] ?? null;
  }
  const lower = retiredId.toLowerCase();
  for (const [key, value] of Object.entries(superseded)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return null;
}

function collectUnseenNews(currentRevision: number, next: CatalogueSnapshot): ModelsPreviewNewsItem[] {
  const byRevision = new Map<number, string>();
  if (next.news && next.revision > currentRevision) {
    byRevision.set(next.revision, next.news);
  }
  for (const item of next.index.newsHistory ?? []) {
    if (item.revision > currentRevision && !byRevision.has(item.revision)) {
      byRevision.set(item.revision, item.text);
    }
  }
  return [...byRevision.entries()].toSorted(([a], [b]) => b - a).map(([revision, text]) => ({ revision, text }));
}

/**
 * Pure diff between the active catalogue snapshot and a verified candidate snapshot.
 */
export function diffCatalogueSnapshots(params: {
  current: CatalogueSnapshot;
  next: CatalogueSnapshot;
  connectedProviders: ReadonlySet<string>;
  currentModelsDate: string | null;
  availableModelsDate: string | null;
  summary: string | null;
}): ModelsPreviewResult {
  const { current, next, connectedProviders } = params;
  const currentByProvider = new Map(current.providers.map((provider) => [provider.id, provider]));
  const nextByProvider = new Map(next.providers.map((provider) => [provider.id, provider]));
  const providerOrder = [
    ...next.providers.map((p) => p.id),
    ...current.providers.map((p) => p.id).filter((id) => !nextByProvider.has(id)),
  ];

  const added: ModelsPreviewAddedItem[] = [];
  const updated: ModelsPreviewUpdatedItem[] = [];
  const retired: ModelsPreviewRetiredItem[] = [];

  for (const providerId of providerOrder) {
    const beforeProvider = currentByProvider.get(providerId);
    const afterProvider = nextByProvider.get(providerId);
    const hasAccount = connectedProviders.has(providerId.toLowerCase());
    const beforeModels = new Map((beforeProvider?.models ?? []).map((row) => [row.id, row]));
    const afterModels = new Map((afterProvider?.models ?? []).map((row) => [row.id, row]));

    for (const row of afterProvider?.models ?? []) {
      const prev = beforeModels.get(row.id);
      if (!prev) {
        added.push({
          provider: providerId,
          id: row.id,
          name: row.name,
          releasedAt: row.releasedAt ?? null,
          tagline: row.tagline ?? null,
          hasAccount,
        });
      } else {
        const changes = describeRowChanges(prev, row);
        if (changes.length > 0) {
          updated.push({
            provider: providerId,
            id: row.id,
            name: row.name,
            changes,
            hasAccount,
          });
        }
      }
    }

    for (const prev of beforeProvider?.models ?? []) {
      if (afterModels.has(prev.id)) {
        continue;
      }
      const successorId = afterProvider ? resolveSuccessorId(afterProvider.superseded, prev.id) : null;
      const successorRow = successorId ? afterModels.get(successorId) : undefined;
      retired.push({
        provider: providerId,
        id: prev.id,
        name: prev.name,
        hasAccount,
        successorId,
        successorName: successorRow?.name ?? successorId,
        sameAccountOnly: true,
        costsMore: successorCostsMore(prev, successorRow),
        stopsIfUnavailableOnAccount: true,
      });
    }
  }

  return {
    upToDate: next.revision <= current.revision,
    currentModelsDate: params.currentModelsDate,
    availableModelsDate: params.availableModelsDate,
    currentRevision: current.revision,
    availableRevision: next.revision,
    summary: params.summary,
    added,
    updated,
    retired,
    news: collectUnseenNews(current.revision, next),
  };
}

export type PreviewPendingModelsOutcome =
  | { ok: true; preview: ModelsPreviewResult }
  | {
      ok: false;
      kind: "network" | "signature" | "invalid";
      code?: "choice_required" | "env_disabled" | "models_disabled" | "no_pending_update";
      reason: string;
    };

/**
 * Fetches, verifies in memory, and diffs the pending published model list
 * referenced by a verified `latest.json` `models` pointer. Writes nothing to disk.
 */
export async function previewPendingModels(params: {
  pointer: LatestModelsPointer;
  current: CatalogueSnapshot;
  bundled: CatalogueSnapshot;
  publicKey: KeyObject;
  fetch: typeof fetch;
  connectedProviders: ReadonlySet<string>;
  currentModelsDate: string | null;
  allowOrigin?: string;
  runtimeVersion?: string;
  timeoutMs?: number;
}): Promise<PreviewPendingModelsOutcome> {
  if (params.pointer.revision <= params.current.revision) {
    return {
      ok: true,
      preview: {
        upToDate: true,
        currentModelsDate: params.currentModelsDate,
        availableModelsDate: params.pointer.publishedAt,
        currentRevision: params.current.revision,
        availableRevision: params.pointer.revision,
        summary: params.pointer.summary,
        added: [],
        updated: [],
        retired: [],
        news: [],
      },
    };
  }

  const indexResp = await fetchFeedResource({
    fetch: params.fetch,
    url: params.pointer.url,
    allowOrigin: params.allowOrigin,
    timeoutMs: params.timeoutMs,
    maxBytes: MAX_CATALOGUE_FILE_BYTES,
  });
  if (!indexResp.ok) {
    return indexResp;
  }
  if (indexResp.status !== 200) {
    return { ok: false, kind: "network", reason: `Model list index answered HTTP ${indexResp.status}.` };
  }
  const indexBytes = await indexResp.text();
  if (sha256Hex(indexBytes) !== params.pointer.sha256) {
    return {
      ok: false,
      kind: "signature",
      reason: "Model list index failed SHA-256 verification against the signed updates manifest.",
    };
  }

  const sigResp = await fetchFeedResource({
    fetch: params.fetch,
    url: `${params.pointer.url}.sig`,
    allowOrigin: params.allowOrigin,
    timeoutMs: params.timeoutMs,
    maxBytes: MAX_SIGNATURE_BYTES,
  });
  if (!sigResp.ok) {
    return sigResp;
  }
  if (sigResp.status !== 200) {
    return { ok: false, kind: "network", reason: `Model list signature answered HTTP ${sigResp.status}.` };
  }
  const signature = await sigResp.text();
  if (!verifyCatalogueIndexSignature(indexBytes, signature, params.publicKey)) {
    return { ok: false, kind: "signature", reason: "Model list signature failed verification." };
  }

  let rawIndex: unknown;
  try {
    rawIndex = JSON.parse(indexBytes);
  } catch {
    return { ok: false, kind: "invalid", reason: "Model list index is not valid JSON." };
  }
  const parsed = readPublishedIndex(rawIndex, { lenient: true });
  if (!parsed.ok) {
    return { ok: false, kind: "invalid", reason: parsed.errors.join("; ") };
  }
  if (parsed.value.revision !== params.pointer.revision) {
    return {
      ok: false,
      kind: "signature",
      reason: `Model list revision ${parsed.value.revision} does not match signed updates manifest revision ${params.pointer.revision}.`,
    };
  }

  const inHandById = new Map(params.current.providers.map((provider) => [provider.id, provider]));
  const files = new Map<string, string>();
  for (const entry of parsed.value.providers) {
    const held = inHandById.get(entry.id);
    if (held && held.sha256 === entry.sha256) {
      files.set(entry.id, held.bytes);
      continue;
    }
    let providerUrl: string;
    try {
      providerUrl = new URL(entry.url, params.pointer.url).toString();
    } catch {
      return { ok: false, kind: "invalid", reason: `Provider ${entry.id} has an invalid URL.` };
    }
    const checkedUrl = validateFeedTargetUrl(providerUrl, { allowOrigin: params.allowOrigin });
    if (!checkedUrl.ok) {
      return { ok: false, kind: "invalid", reason: `Provider ${entry.id}: ${checkedUrl.error}` };
    }
    const fileResp = await fetchFeedResource({
      fetch: params.fetch,
      url: checkedUrl.url,
      allowOrigin: params.allowOrigin,
      timeoutMs: params.timeoutMs,
      maxBytes: MAX_CATALOGUE_FILE_BYTES,
    });
    if (!fileResp.ok) {
      return fileResp;
    }
    if (fileResp.status !== 200) {
      return {
        ok: false,
        kind: "network",
        reason: `Provider ${entry.id} answered HTTP ${fileResp.status}.`,
      };
    }
    files.set(entry.id, await fileResp.text());
  }

  const verified = verifyCatalogue({
    indexBytes,
    signature,
    files,
    origin: "cache",
    bundled: params.bundled,
    publicKey: params.publicKey,
    runtimeVersion: params.runtimeVersion,
  });
  if (!verified.ok) {
    return { ok: false, kind: "signature", reason: verified.errors.join("; ") };
  }

  return {
    ok: true,
    preview: diffCatalogueSnapshots({
      current: params.current,
      next: verified.value,
      connectedProviders: params.connectedProviders,
      currentModelsDate: params.currentModelsDate,
      availableModelsDate: params.pointer.publishedAt,
      summary: params.pointer.summary,
    }),
  };
}
