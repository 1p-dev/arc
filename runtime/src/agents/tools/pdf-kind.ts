import {
  curatedMediaFallbackChain,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { withAuthProfileStoreReadScope } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { hasStaticProviderAuth } from "../model-auth.js";
import { modelKey } from "../model-key.js";
import { isProviderSwitchedOff } from "../providers/provider-access.js";
import { routerMediaKindRows, routerProviderHasMediaRows } from "../providers/router-media-models.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../routing/kind-resolver.js";
import {
  kindAccountFacts,
  productionKindSources,
  splitKindKey,
  type KindSources,
  withHandWrittenRows,
} from "../routing/kind-sources.js";
import { resolveProviderVisionModelFromConfig } from "./image-tool.helpers.js";
import { resolveDefaultModelRef } from "./model-config.helpers.js";

/**
 * Reading PDFs' two lists (routing experience, lane 3): the one order the `pdf`
 * tool reads a document by, and the Vision tab's PDFs list. Reading a PDF was a
 * chain of the tool's own until 4.0.29, filtered only by "has a credential", so
 * a key kept out of every other kind could read one; it is a kind of the
 * resolver now, and its rows are judged as every kind's are.
 *
 * A row is a chat model on a provider, `provider/model`, that takes a document
 * or an image (the tool sends a document to a native reader, and renders pages
 * to images for the rest). The default order is the chain the tool used: each
 * provider's leading reader in the catalogue (`curatedMediaFallbackChain`), the
 * providers that read a PDF natively first, then the rest; the operator's
 * provider order sorts inside each of those two tiers. A vision model the chat
 * model's own provider declares in the config (a custom provider) leads, as it
 * did. A provider's other readers are offered, in the lower list, until the
 * operator moves one up. `agents.defaults.pdfModel` was read into the order
 * once at the upgrade (gateway/kind-lists-seed.ts).
 *
 * The levels: a PDF runs on chat's own dispatch, so a sign-in serves it and the
 * provider's switch holds (off); the account's place for reading PDFs, which
 * the upgrade took from describing images (`kindAccountFacts`); the model's
 * switch. An ignored model serves nothing.
 */

export type PdfKindDeps = {
  sources?: KindSources;
  agentDir?: string;
  authStore?: AuthProfileStore;
  /** Why a provider cannot read a PDF now, as a value; undefined when it can. Absent: the provider's switch and its credential. */
  blockOf?: (provider: string) => string | undefined;
};

/** A provider's rows that can read a PDF: a dispatchable chat row that takes a document or an image. */
function readerIds(provider: string): Array<{ id: string; native: boolean }> {
  return curatedRowsForProvider(provider)
    .filter(
      (row) =>
        row.api &&
        !isCuratedChatUnsupported(provider, row.id) &&
        (row.input.includes("document") || row.input.includes("image")),
    )
    .map((row) => ({ id: row.id, native: row.input.includes("document") }));
}

function pdfRows(cfg: PlayerOneConfig): KindRow[] {
  const rows: KindRow[] = [];
  const seen = new Set<string>();
  const push = (row: KindRow) => {
    if (!seen.has(row.key)) {
      seen.add(row.key);
      rows.push(row);
    }
  };
  // A vision model the chat model's own provider declares in the config led the old chain.
  const primary = resolveDefaultModelRef(cfg);
  const declared = primary ? resolveProviderVisionModelFromConfig({ cfg, provider: primary.provider }) : null;
  const declaredParts = declared ? splitKindKey(declared) : undefined;
  if (declared && declaredParts) {
    push({ key: declared, provider: declaredParts.provider, tier: 0 });
  }
  for (const ref of curatedMediaFallbackChain("document")) {
    const parts = splitKindKey(ref);
    if (!parts) {
      continue;
    }
    const readers = readerIds(parts.provider);
    // Native readers (a row that takes a document) are the first tier, as they led the chain.
    const tier = readers.some((reader) => reader.id === parts.model && reader.native) ? 1 : 2;
    push({ key: ref, provider: parts.provider, tier });
    for (const reader of readers) {
      if (reader.id !== parts.model) {
        push({ key: modelKey(parts.provider, reader.id), provider: parts.provider, tier, offeredOnly: true });
      }
    }
  }
  for (const row of routerMediaKindRows("pdf-reading")) {
    push({
      key: modelKey(row.provider, row.model),
      provider: row.provider,
      tier: row.tier,
      ...(row.leading ? {} : { offeredOnly: true }),
    });
  }
  return rows;
}

export function pdfReadingKindOrder(params: { cfg: PlayerOneConfig } & PdfKindDeps): KindOrder {
  return withAuthProfileStoreReadScope(() => {
    const { cfg } = params;
    const sources = params.sources ?? productionKindSources("pdf-reading");
    const stored = sources.stored();
    const ignored = sources.ignored();
    // A row the operator placed by hand on a provider that has readers (a model the catalogue does not list) is a row.
    const rows = withHandWrittenRows(pdfRows(cfg), stored, (provider) =>
      readerIds(provider).length > 0 || routerProviderHasMediaRows(provider, "pdf-reading") ? provider : undefined,
    );
    const rawBlockOf =
      params.blockOf ??
      ((provider: string): string | undefined => {
        // Chat's own dispatch: a sign-in serves it, and the provider's switch holds.
        if (isProviderSwitchedOff(provider)) {
          return "switched-off";
        }
        return hasStaticProviderAuth({ provider, cfg, agentDir: params.agentDir }) ? undefined : "not-connected";
      });
    // Call-local memo: evaluate each provider once for this resolution, never across calls or agents.
    const blockCache = new Map<string, string | undefined>();
    const blockOf = (provider: string): string | undefined => {
      if (blockCache.has(provider)) {
        return blockCache.get(provider);
      }
      const verdict = rawBlockOf(provider);
      blockCache.set(provider, verdict);
      return verdict;
    };
    return resolveKindOrder({
      kind: "pdf-reading",
      rows,
      stored,
      facts: {
        providerOrder: sources.providerOrder(),
        providerBlock: (row) => blockOf(row.provider),
        ignored: (row) => ignored.has(row.key),
        ...kindAccountFacts({ kind: "pdf-reading", authStore: params.authStore, agentDir: params.agentDir }),
      },
    });
  });
}
