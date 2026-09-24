// Boot-time scan that rewrites stale model-routing pins in openclaw.json
// to the provider's current flagship.
//
// The curated rows of the catalogue in hand (curated-models.ts, THE single
// catalogue; the old inject-curated-models.ts is removed) are the source of
// truth for what's currently "available". Anything pinned in
// agents.defaults.model.*, agents.list[*].*, channels.modelByChannel.*,
// heartbeat.model, etc. that references a curated
// provider but a model id not among that provider's current rows is
// considered stale. A stale id the catalogue names as superseded
// (curatedSuccessor) is rewritten to that successor, which is the same-tier
// replacement; any other stale id is rewritten to the provider's flagship --
// its `recommended: true` row via recommendedModelForProvider, NOT the first
// row. Rows are presentation-ordered, so the first is not the routing
// default; rewriting to it could silently escalate a stale pin onto a pricier
// row than the recommended one.
//
// Why this exists: when Anthropic deprecates 4.6 or OpenAI retires gpt-5,
// any agent or channel pinned to that id would fail at request time. Auto-
// rewriting at boot keeps installs current without operator intervention.
//
// Scope:
//  - Only rewrites strings of the form `<curated-provider>/<id>`, where the
//    provider is one the catalogue in hand curates -- every provider with a
//    row, read when the scan runs, so a provider the catalogue gains is covered
//    with no code change. (Until 2026-09-24 this was a hard-coded anthropic /
//    openai / openai-codex list, so a superseded Gemini or GLM pin never moved.)
//  - Custom providers, openrouter, bare ids, aliases left alone.
//  - Fallback arrays: a superseded entry is REPLACED in place by its
//    successor (unless the successor is already listed); any other stale
//    entry is DROPPED, not replaced (avoids duplicating the primary or
//    flagship).
//  - Scalar slots (primary, heartbeat.model, channel
//    overrides): stale value REPLACED with provider flagship.
//  - The deprecated agents.defaults.compaction.model compatibility field is
//    ignored by both the runtime and this scanner.
//  - models.providers.<curated provider>.models: whole entries the catalogue
//    defines (copies an onboarding flow wrote) are DROPPED, as are entries the
//    provider refuses at dispatch anyway; an entry dispatch would still use is
//    kept as the operator's own. Nothing else under models.providers is read.
//  - Withdrawn models (the remove list in removed-models.ts -- ids a provider
//    has retired entirely) are always DROPPED, never replaced: there is no
//    working substitute, so a scalar slot is deleted (resolver falls back to
//    the system default) and array entries are removed. This applies to ANY
//    provider, not just the curated ones.
//
// Model Router chains (the routing store, routing.db) are deliberately NOT
// scanned here: the router validates every chain against the live model
// catalogue at resolution time -- unknown/withdrawn models are skipped and
// flagged (route.model_unavailable), and the flags purge when the catalogue
// changes. Boot-rewriting store rows would duplicate that mechanism (and a
// rewriting scanner walking into definitions is how the gpt-5.3-codex
// schema-corruption incident happened). This file's remaining scope is the
// OTHER config model refs (heartbeat/channel overrides) plus any
// legacy pins on installs that have not migrated yet.
//
// A pin written as a SPELLING of a current row (one of its otherIds, a case
// variant, or a dated snapshot of an other id) is rewritten to the row's own
// id and logged as "<spelling> is <row id>". A spelling may be a name only the
// catalogue knows, and the provider's API can refuse it, so config holds
// canonical ids and no dispatch path depends on normalising. A dated snapshot
// of the row id itself is a real id and stays.
//
// Idempotent: subsequent runs on a fresh config are no-ops.

import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import {
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  curatedSuccessor,
  isCuratedModel,
  isCuratedProvider,
  isCurrentRowOrDatedSnapshot,
} from "./curated-models.js";
import { isRemovedModel } from "./removed-models.js";

// --- Provider flagship + curated lookup ------------------------------------

interface ProviderInfo {
  flagship: string | null;
}

// A curated provider's flagship: its `recommended: true` row,
// else its first row, as recommendedModelForProvider answers. Read when a scan
// runs, never at import, so the boot scan sees the catalogue confirmed at
// startup and the scan after a refresh sees the refreshed one.
function providerInfo(provider: string): ProviderInfo | undefined {
  if (!isCuratedProvider(provider)) {
    return undefined;
  }
  const rows = curatedRowsForProvider(provider);
  return { flagship: (rows.find((row) => row.recommended === true) ?? rows[0])?.id ?? null };
}

type ReplacementDecision =
  | { kind: "fresh" }
  | { kind: "not-curated" }
  // A current row written as one of its spellings (an other id, a case
  // variant, a dated snapshot of an other id): rewritten to the row id, which
  // is the id the provider's API accepts.
  | { kind: "spelling"; canonical: string }
  // `superseded` means the replacement is the catalogue's named successor
  // (curatedSuccessor), not the provider flagship stood in for an unknown id.
  | { kind: "stale"; replacement: string | null; superseded: boolean };

function classify(modelRef: string): ReplacementDecision {
  const slashIdx = modelRef.indexOf("/");
  if (slashIdx <= 0) {
    return { kind: "not-curated" };
  }
  const provider = modelRef.slice(0, slashIdx);
  const id = modelRef.slice(slashIdx + 1);
  const info = providerInfo(provider);
  if (!info) {
    return { kind: "not-curated" };
  }
  // A dated snapshot of a current row still names that row: repointing it
  // would silently move the pin to the flagship, a different (often dearer)
  // tier the operator never chose. Only a date suffix counts, so a sibling
  // tier that is not a row stays stale.
  if (isCurrentRowOrDatedSnapshot(provider, id)) {
    const rowId = curatedRowIdForSpelling(provider, id);
    return rowId ? { kind: "spelling", canonical: `${provider}/${rowId}` } : { kind: "fresh" };
  }
  const successor = curatedSuccessor(provider, id);
  if (successor) {
    return { kind: "stale", replacement: `${provider}/${successor}`, superseded: true };
  }
  return {
    kind: "stale",
    replacement: info.flagship ? `${provider}/${info.flagship}` : null,
    superseded: false,
  };
}

// --- Walk -------------------------------------------------------------------

type Edit =
  | { path: string; before: string; after: string; action: "replace" }
  | {
      path: string;
      before: string;
      after: null;
      action: "drop";
      reason: "stale" | "removed" | "catalogue-copy" | "never-dispatches";
    };

const IGNORED_MODEL_PIN_PATHS = new Set(["agents.defaults.compaction.model"]);

function walk(node: unknown, breadcrumbs: string, edits: Edit[]): void {
  if (Array.isArray(node)) {
    // Iterate in reverse so splice indices stay valid.
    for (let i = node.length - 1; i >= 0; i--) {
      const v = node[i];
      if (typeof v === "string") {
        if (isRemovedModel(v)) {
          // Withdrawn model on the remove list: drop it (no substitute).
          edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: null, action: "drop", reason: "removed" });
          node.splice(i, 1);
        } else {
          const decision = classify(v);
          if (decision.kind === "spelling") {
            // The same model, so it keeps its place, unless its row is already listed.
            if (node.includes(decision.canonical)) {
              edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: null, action: "drop", reason: "stale" });
              node.splice(i, 1);
            } else {
              edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: decision.canonical, action: "replace" });
              node[i] = decision.canonical;
            }
            continue;
          }
          if (decision.kind !== "stale") {
            continue;
          }
          // A superseded entry moves to its successor in place, keeping its
          // position in the fallback order, unless the successor is already
          // listed. Any other stale entry is dropped rather than substituted:
          // the flagship is almost certainly listed elsewhere already, and
          // dedup is the safer default.
          if (decision.superseded && decision.replacement && !node.includes(decision.replacement)) {
            edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: decision.replacement, action: "replace" });
            node[i] = decision.replacement;
          } else {
            edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: null, action: "drop", reason: "stale" });
            node.splice(i, 1);
          }
        }
      } else if (v && typeof v === "object") {
        walk(v, `${breadcrumbs}[${i}]`, edits);
      }
    }
    return;
  }
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const v = obj[key];
      const childPath = breadcrumbs ? `${breadcrumbs}.${key}` : key;
      if (IGNORED_MODEL_PIN_PATHS.has(childPath)) {
        continue;
      }
      // Never descend into models.providers: those are catalogue DEFINITIONS,
      // not routing pins. A definition's `id`/`name` string fields would
      // otherwise match a withdrawn-model pattern and get deleted, corrupting
      // the entry into a schema-invalid object (id/name: undefined). The scanner
      // only rewrites pins -- agents.defaults.model.*, agents.list[*].*,
      // channels.modelByChannel.*, heartbeat.model,
      // fallbacks[] -- none of which live under models.providers.
      if (childPath === "models.providers") {
        continue;
      }
      if (typeof v === "string") {
        if (isRemovedModel(v)) {
          // Withdrawn model on the remove list: delete the slot so the resolver
          // falls back to the system default. No replacement -- the operator's
          // chosen model is gone and we don't substitute a different one.
          edits.push({ path: childPath, before: v, after: null, action: "drop", reason: "removed" });
          delete obj[key];
          continue;
        }
        const decision = classify(v);
        if (decision.kind === "spelling") {
          edits.push({ path: childPath, before: v, after: decision.canonical, action: "replace" });
          obj[key] = decision.canonical;
          continue;
        }
        if (decision.kind !== "stale") {
          continue;
        }
        if (decision.replacement === null) {
          // No flagship available for this provider -- drop the key so
          // the resolver falls back to the system default.
          edits.push({ path: childPath, before: v, after: null, action: "drop", reason: "stale" });
          delete obj[key];
        } else {
          edits.push({
            path: childPath,
            before: v,
            after: decision.replacement,
            action: "replace",
          });
          obj[key] = decision.replacement;
        }
      } else if (v && typeof v === "object") {
        walk(v, childPath, edits);
      }
    }
  }
}

// --- Config copies of catalogue rows ----------------------------------------

/**
 * True when the catalogue itself names `provider/id`: a current row or one of
 * its other ids, a dated snapshot of either, a superseded key, or a removed id,
 * all matched as the lookups match (ignoring case).
 */
function catalogueNames(provider: string, id: string): boolean {
  return (
    isCurrentRowOrDatedSnapshot(provider, id) ||
    curatedSuccessor(provider, id) !== undefined ||
    isRemovedModel(`${provider}/${id}`)
  );
}

type SuppressionCheck = (params: { provider: string; id: string; config: Record<string, unknown> }) => boolean;

/** Operator rows already reported as kept, so a scan after every refresh does not repeat the line. */
const reportedOwnRows = new Set<string>();

/**
 * `models.providers.<curated provider>.models` holds rows an onboarding flow
 * copied from the catalogue (zai and moonshot did until 2026-09-24). An inline
 * row wins resolution over the catalogue, so a copy freezes its price, window
 * and grades against every later refresh. This pass drops each WHOLE entry the
 * catalogue defines, and each entry dispatch would refuse anyway (the curated
 * suppression runs before an inline row is used: see resolveExplicitModelWith
 * Registry in agents/pi-embedded-runner/model.ts). It never edits a field inside
 * an entry and never touches the connection fields, so the corruption that keeps
 * the walk out of `models.providers` cannot happen here. An entry dispatch would
 * still use is the operator's own model: it stays, and is reported once.
 */
async function dropCatalogueCopies(
  config: Record<string, unknown>,
  edits: Edit[],
  kept: string[],
  loadSuppression: () => Promise<SuppressionCheck>,
): Promise<void> {
  const providers = (config as { models?: { providers?: unknown } }).models?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return;
  }
  let suppressed: SuppressionCheck | undefined;
  for (const [provider, entry] of Object.entries(providers as Record<string, unknown>)) {
    const models = (entry as { models?: unknown } | null)?.models;
    if (!isCuratedProvider(provider) || !Array.isArray(models)) {
      continue;
    }
    for (let i = models.length - 1; i >= 0; i--) {
      const id = (models[i] as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || !id.trim()) {
        continue;
      }
      const path = `models.providers.${provider}.models[${i}]`;
      const ref = `${provider}/${id}`;
      if (catalogueNames(provider, id)) {
        edits.push({ path, before: ref, after: null, action: "drop", reason: "catalogue-copy" });
        models.splice(i, 1);
        continue;
      }
      suppressed ??= await loadSuppression();
      if (suppressed({ provider, id, config })) {
        edits.push({ path, before: ref, after: null, action: "drop", reason: "never-dispatches" });
        models.splice(i, 1);
      } else {
        kept.push(ref);
      }
    }
  }
}

/** The dispatch suppression check, loaded lazily; a failure to load keeps every row (fail open). */
async function loadDispatchSuppression(): Promise<SuppressionCheck> {
  try {
    const { shouldSuppressBuiltInModel } = await import("./model-routing-check.runtime.js");
    return ({ provider, id, config }) => shouldSuppressBuiltInModel({ provider, id, config });
  } catch {
    return () => false;
  }
}

// --- Per-model setting maps -------------------------------------------------

/**
 * `agents.defaults.models` (and an agent's own `models`) is keyed BY model
 * ref, and the picker trusts every key it lists, so a key naming a model the
 * catalogue dropped kept that model visible. The walk above only rewrites
 * values, so keys get their own pass: a key written as a spelling of a row
 * moves to the row's own key, and a key on a curated provider that is no
 * longer a row moves to its successor's key (its alias and settings kept,
 * merged under any the successor already has), and one with no successor is
 * dropped. Keys on providers the catalogue does not curate are the
 * operator's own and are never touched.
 */
function migrateModelMapKeys(map: Record<string, unknown>, path: string, edits: Edit[]): void {
  for (const key of Object.keys(map)) {
    const slash = key.indexOf("/");
    if (slash <= 0) {
      continue;
    }
    const provider = key.slice(0, slash);
    const id = key.slice(slash + 1);
    if (!isCuratedProvider(provider)) {
      continue;
    }
    // A key written as a spelling of a current row moves to the row's own key.
    const spelled = curatedRowIdForSpelling(provider, id);
    if (!spelled && isCuratedModel(provider, id)) {
      continue;
    }
    const target = spelled ?? curatedSuccessor(provider, id);
    const value = map[key];
    delete map[key];
    if (!target) {
      edits.push({ path: `${path}[${key}]`, before: key, after: null, action: "drop", reason: "stale" });
      continue;
    }
    const nextKey = `${provider}/${target}`;
    const existing = map[nextKey];
    map[nextKey] =
      existing && typeof existing === "object" && value && typeof value === "object"
        ? { ...(value as Record<string, unknown>), ...(existing as Record<string, unknown>) }
        : (existing ?? value);
    edits.push({ path: `${path}[${key}]`, before: key, after: nextKey, action: "replace" });
  }
}

function migrateModelSettingKeys(config: unknown, edits: Edit[]): void {
  const agents = (config as { agents?: { defaults?: { models?: unknown }; list?: unknown } } | null)?.agents;
  const defaults = agents?.defaults?.models;
  if (defaults && typeof defaults === "object" && !Array.isArray(defaults)) {
    migrateModelMapKeys(defaults as Record<string, unknown>, "agents.defaults.models", edits);
  }
  if (Array.isArray(agents?.list)) {
    agents.list.forEach((agent, index) => {
      const models = (agent as { models?: unknown } | null)?.models;
      if (models && typeof models === "object" && !Array.isArray(models)) {
        migrateModelMapKeys(models as Record<string, unknown>, `agents.list[${index}].models`, edits);
      }
    });
  }
}

/** True when `ref` is a spelling of a current row (see curatedRowIdForSpelling). */
function spellingOf(ref: string): boolean {
  const slash = ref.indexOf("/");
  return slash > 0 && curatedRowIdForSpelling(ref.slice(0, slash), ref.slice(slash + 1)) !== undefined;
}

/** Why a pin was repointed: it is a spelling of a row, the catalogue named a successor, or it is no longer a row. */
function whyReplaced(before: string): string {
  const slash = before.indexOf("/");
  const provider = before.slice(0, slash);
  const id = before.slice(slash + 1);
  // A per-model setting key is logged by its key; the key and the pin share the ref shape.
  const rowId = slash > 0 ? curatedRowIdForSpelling(provider, id) : undefined;
  if (rowId) {
    return `${id} is ${rowId}`;
  }
  const successor = slash > 0 ? curatedSuccessor(provider, id) : undefined;
  return successor ? `superseded by ${successor}` : "no longer a row; moved to the provider's recommended row";
}

// --- Public surface ---------------------------------------------------------

export interface ModelRoutingCheckResult {
  scanned: boolean;
  edits: Edit[];
  written: boolean;
}

export async function checkAndFixModelRouting(params: {
  stateDir: string;
  logger: { info: (msg: string) => void; warn: (msg: string) => void };
  apply?: boolean;
  /** Tests only: stands in for the dispatch suppression check. */
  suppressionCheck?: SuppressionCheck;
}): Promise<ModelRoutingCheckResult> {
  const apply = params.apply ?? true;

  // Locked read-modify-write with a runtime snapshot refresh (#139):
  // mutateConfigFile resolves the config via the central path (so
  // EASY_CONFIG_PATH wins -- params.stateDir is retained on the signature
  // for logging/scoping), reads fresh under the shared lock, composes the
  // per-agent registration files, and persists via the SDK writeConfigFile so
  // the running runtime sees the rewritten pins immediately. The raw write it
  // replaces was invisible to the pinned runtime snapshot and could be
  // clobbered by the runtime's next own write. Dry-run and no-edit passes map
  // to SKIP_WRITE (no write at all). Fail-open: any error defers to the next
  // boot.
  const edits: Edit[] = [];
  const kept: string[] = [];
  const check = params.suppressionCheck;
  const loadSuppression = check ? async () => check : loadDispatchSuppression;
  try {
    const outcome = await mutateConfigFile(
      async (config) => {
        await dropCatalogueCopies(config, edits, kept, loadSuppression);
        migrateModelSettingKeys(config, edits);
        walk(config, "", edits);
        if (edits.length === 0 || !apply) {
          return SKIP_WRITE;
        }
        return true;
        // Generous lock budget: boot writers queue on the shared config lock.
      },
      { lockTimeoutMs: 60_000, label: "model-routing-check" },
    );

    for (const edit of edits) {
      if (edit.action === "replace") {
        const kind = spellingOf(edit.before) ? "pin" : "stale pin";
        params.logger.warn(
          `[model-routing] ${kind} ${edit.path}: ${edit.before} -> ${edit.after} (${whyReplaced(edit.before)})`,
        );
      } else if (edit.reason === "removed") {
        params.logger.warn(`[model-routing] withdrawn model ${edit.path}: ${edit.before} (dropped)`);
      } else if (edit.reason === "catalogue-copy") {
        params.logger.warn(`[model-routing] ${edit.before}: config copy dropped, the catalogue defines it`);
      } else if (edit.reason === "never-dispatches") {
        params.logger.warn(
          `[model-routing] ${edit.before}: config row dropped, it is not in the catalogue and its provider refuses it at dispatch, so it could never run`,
        );
      } else {
        params.logger.warn(`[model-routing] stale pin ${edit.path}: ${edit.before} (dropped, no flagship available)`);
      }
    }

    for (const ref of kept) {
      if (!reportedOwnRows.has(ref)) {
        reportedOwnRows.add(ref);
        params.logger.info(`[model-routing] ${ref} is not in the catalogue; kept as the operator's own row`);
      }
    }

    if (edits.length === 0) {
      return { scanned: true, edits: [], written: false };
    }
    if (outcome === SKIP_WRITE) {
      params.logger.info(`[model-routing] dry-run: ${edits.length} stale pin(s) found, not written`);
      return { scanned: true, edits, written: false };
    }
    params.logger.info(`[model-routing] rewrote ${edits.length} stale pin(s) in the config`);
    return { scanned: true, edits, written: true };
  } catch (err) {
    // Pre-onboarding (no config yet) is normal and silent; an unparseable
    // config or write failure is worth a warn. Either way, defer to next boot.
    if ((err as { code?: string })?.code !== "ENOENT") {
      params.logger.warn(
        `[model-routing] could not parse or write the config: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { scanned: false, edits: [], written: false };
  }
}
