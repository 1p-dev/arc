// Boot-time scan that rewrites stale model-routing pins in 1p.json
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
//  - Custom providers, openrouter, bare ids, aliases left alone, and an
//    amazon-bedrock pin the catalogue neither carries nor supersedes (a Geo
//    or In-Region id, which moving to a Global row would send elsewhere, or a
//    Global id for a model the catalogue holds out).
//  - Fallback arrays: a superseded entry is REPLACED in place by its
//    successor (unless the successor is already listed); any other stale
//    entry is DROPPED, not replaced (avoids duplicating the primary or
//    flagship).
//  - Scalar slots (primary, heartbeat.model, channel
//    overrides): stale value REPLACED with provider flagship.
//  - The deprecated agents.defaults.compaction.model compatibility field is
//    ignored by both the runtime and this scanner.
//  - models.providers.<curated provider>.models: ONLY whole entries the
//    catalogue defines (copies the retired injector or an onboarding flow
//    wrote) are DROPPED, after a dated copy of each is written to
//    <state dir>/player-one.removed-model-rows.<date>.json. Any other entry is the
//    operator's own and stays. Nothing else under models.providers is read.
//  - Withdrawn models (the remove list in removed-models.ts -- ids a provider
//    has retired entirely) are always DROPPED, never replaced: there is no
//    working substitute, so a scalar slot is deleted (resolver falls back to
//    the system default) and array entries are removed. This applies to ANY
//    provider, not just the curated ones. A scalar slot that names an account
//    is the exception: it stays as written, since the system default may run
//    on another account.
//  - A pin's `@account` goes with it to the replacement.
//
// Model Router chains (the routing store, routing.db) are deliberately NOT
// scanned here: the router validates every chain against the live model
// catalogue at resolution time -- unknown/withdrawn models are skipped and
// flagged (route.model_unavailable), and the flags purge when the catalogue
// changes. Boot-rewriting store rows would duplicate that mechanism (and a
// rewriting scanner that walks into definitions corrupts the schema). This file's remaining scope is the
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

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AMAZON_BEDROCK_PROVIDER_ID } from "../agents/amazon-bedrock-region.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { bundledProviderHasActivePerKeyModelList } from "../agents/providers/router-account-lists.js";
import { formatChainEntry, type ParsedChainEntry, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { isPlayerOneAiModel, playerOneLegacyTrialModelRef } from "../canon/player-one-plans.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import {
  curatedRowIdForSpelling,
  curatedSuccessor,
  isCuratedModel,
  isCuratedProvider,
  isCurrentRowOrDatedSnapshot,
  recommendedModelForProvider,
} from "./curated-models.js";
import { isRemovedModel } from "./removed-models.js";

// --- Provider flagship + curated lookup ------------------------------------

interface ProviderInfo {
  flagship: string | null;
}

// A curated provider's flagship: its `recommended: true` row, else its first
// non-manualOnly row, via recommendedModelForProvider. Read when a scan runs,
// never at import, so the boot scan sees the catalogue confirmed at startup
// and the scan after a refresh sees the refreshed one.
function providerInfo(provider: string): ProviderInfo | undefined {
  if (!isCuratedProvider(provider) || bundledProviderHasActivePerKeyModelList(provider)) {
    return undefined;
  }
  return { flagship: recommendedModelForProvider(provider) };
}

/**
 * A Player One Trial pin this pass leaves exactly as written (A-1201-11): Player One AI itself, which is gone only
 * while no trial plan holds a model and serves again when one does. It is passed over at run time and kept, never
 * moved. Player One Provider's own rows are never hidden by a plan any more (D-1207, two extensions).
 */
function heldByPlayerOnePlan(provider: string, id: string): boolean {
  // A pin still spelled the way it was before the trial had its own provider names the trial too, and is kept.
  const ref = playerOneLegacyTrialModelRef(provider.trim(), id.trim().toLowerCase()) ?? {
    provider,
    model: id.trim().toLowerCase(),
  };
  return isPlayerOneAiModel(ref.provider, ref.model);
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

const CHAIN_MODEL_PATH = /^agents\.(?:defaults|list\[\d+\])\.model(?:\.(?:primary|fallbacks(?:\[\d+\])?))?$/u;
const CHAIN_PICK_PATH = /^agents\.defaults\.modelPicks\.[^.[\]]+$/u;
const TRAILING_BRACKETS = /(?:\s*\[[^[\]]*\])+$/u;

function isChainSlotPath(configPath: string): boolean {
  return CHAIN_MODEL_PATH.test(configPath) || CHAIN_PICK_PATH.test(configPath);
}

interface ParsedPinRef {
  provider: string;
  id: string;
  bareRef: string;
  profileSuffix: string;
  thinking?: ParsedChainEntry["thinking"];
  harness?: ParsedChainEntry["harness"];
  /** True when `raw` carries a trailing bracket that this slot's reader does not accept. */
  unparsedBracket: boolean;
}

/**
 * Split optional trailing `@account` (and `[thinking,harness=]` / `[]` only in
 * chain-parsed slots) off a `<provider>/<id>` config pin. Unaccepted brackets
 * (`[1m]`, `[not-a-level]`, or any bracket in a non-chain slot) are marked
 * `unparsedBracket` so `classify` replaces them with a working pin rather than
 * leaving them broken, while still preserving any `@account`.
 */
function parsePinRef(raw: string, chainSlot: boolean): ParsedPinRef | undefined {
  let ref = raw.trim();
  let thinking: ParsedChainEntry["thinking"];
  let harness: ParsedChainEntry["harness"];
  let unparsedBracket = false;
  if (chainSlot) {
    const entry = splitTrailingThinkingLevel(ref);
    if (entry.invalidThinking !== undefined || entry.invalidHarness !== undefined) {
      unparsedBracket = true;
      ref = entry.ref;
    } else {
      ({ ref, thinking, harness } = entry);
    }
  }
  // Off before the account is split: `@20250929[high]` would read as an account, not as the model's date.
  if (TRAILING_BRACKETS.test(ref)) {
    unparsedBracket = true;
    thinking = undefined;
    harness = undefined;
    ref = ref.replace(TRAILING_BRACKETS, "").trim();
  }
  const { model: bareRef, profile } = splitTrailingAuthProfile(ref);
  const slashIdx = bareRef.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= bareRef.length - 1) {
    return undefined;
  }
  return {
    provider: bareRef.slice(0, slashIdx),
    id: bareRef.slice(slashIdx + 1),
    bareRef,
    profileSuffix: profile ? `@${profile}` : "",
    ...(thinking ? { thinking } : {}),
    ...(harness ? { harness } : {}),
    unparsedBracket,
  };
}

function formatPinRef(parsed: ParsedPinRef, nextBareRef: string): string {
  const withProfile = `${nextBareRef}${parsed.profileSuffix}`;
  if (!parsed.thinking && !parsed.harness) {
    return withProfile;
  }
  return formatChainEntry(withProfile, parsed.thinking, parsed.harness ?? null);
}

function isRemovedPinRef(raw: string, parsed: ParsedPinRef | undefined): boolean {
  return isRemovedModel(parsed && !parsed.unparsedBracket ? parsed.bareRef : raw);
}

function classify(parsed: ParsedPinRef | undefined): ReplacementDecision {
  if (!parsed) {
    return { kind: "not-curated" };
  }
  const { provider, id } = parsed;
  if (!parsed.unparsedBracket && heldByPlayerOnePlan(provider, id)) {
    return { kind: "not-curated" };
  }
  const info = providerInfo(provider);
  if (!info) {
    return { kind: "not-curated" };
  }
  if (!parsed.unparsedBracket) {
    // A dated snapshot of a current row still names that row: repointing it
    // would silently move the pin to the flagship, a different (often dearer)
    // tier the operator never chose. Only a date suffix counts, so a sibling
    // tier that is not a row stays stale.
    if (isCurrentRowOrDatedSnapshot(provider, id)) {
      const rowId = curatedRowIdForSpelling(provider, id);
      return rowId ? { kind: "spelling", canonical: formatPinRef(parsed, `${provider}/${rowId}`) } : { kind: "fresh" };
    }
    const successor = curatedSuccessor(provider, id);
    if (successor) {
      return { kind: "stale", replacement: formatPinRef(parsed, `${provider}/${successor}`), superseded: true };
    }
  }
  // An Amazon Bedrock pin the catalogue neither carries nor supersedes is left
  // as the operator's own; dispatch refuses it with a message naming the row to
  // choose (player-one-models). Outside the Global profile (a Geo `us.`/`eu.`
  // profile, or an In-Region id) the pin keeps its requests in one geography
  // or region, and moving it to the flagship, a Global row, would move its
  // data. A Global id is just as often another maker's model (AWS documents
  // `global.openai.*` ids this catalogue holds out), so the flagship, Claude
  // Opus at its price, would be a different model the operator never chose.
  if (provider === AMAZON_BEDROCK_PROVIDER_ID) {
    return { kind: "not-curated" };
  }
  return {
    kind: "stale",
    replacement: info.flagship ? formatPinRef(parsed, `${provider}/${info.flagship}`) : null,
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
      reason: "stale" | "removed" | "catalogue-copy";
    };

const IGNORED_MODEL_PIN_PATHS = new Set(["agents.defaults.compaction.model"]);

function walk(node: unknown, breadcrumbs: string, edits: Edit[]): void {
  if (Array.isArray(node)) {
    const chainSlot = isChainSlotPath(breadcrumbs);
    // Iterate in reverse so splice indices stay valid.
    for (let i = node.length - 1; i >= 0; i--) {
      const v = node[i];
      if (typeof v === "string") {
        const parsed = parsePinRef(v, chainSlot);
        if (isRemovedPinRef(v, parsed)) {
          // Withdrawn model on the remove list: drop it (no substitute).
          edits.push({ path: `${breadcrumbs}[${i}]`, before: v, after: null, action: "drop", reason: "removed" });
          node.splice(i, 1);
        } else {
          const decision = classify(parsed);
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
        const parsed = parsePinRef(v, isChainSlotPath(childPath));
        if (isRemovedPinRef(v, parsed)) {
          if (parsed?.profileSuffix) {
            // Never delete a scalar slot that names an account: deleting drops
            // it onto the system default (potentially another payer).
            continue;
          }
          // Withdrawn model on the remove list: delete the slot so the resolver
          // falls back to the system default. No replacement -- the operator's
          // chosen model is gone and we don't substitute a different one.
          edits.push({ path: childPath, before: v, after: null, action: "drop", reason: "removed" });
          delete obj[key];
          continue;
        }
        const decision = classify(parsed);
        if (decision.kind === "spelling") {
          edits.push({ path: childPath, before: v, after: decision.canonical, action: "replace" });
          obj[key] = decision.canonical;
          continue;
        }
        if (decision.kind !== "stale") {
          continue;
        }
        if (decision.replacement === null) {
          if (parsed?.profileSuffix) {
            continue;
          }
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

/** Operator rows already reported as kept, so a scan after every refresh does not repeat the line. */
const reportedOwnRows = new Set<string>();

/** A whole config row the pass removed, exactly as it was written. */
interface RemovedModelRow {
  provider: string;
  row: unknown;
}

/**
 * `models.providers.<curated provider>.models` holds rows an onboarding flow or
 * the retired boot injector copied from the catalogue. An inline row wins
 * resolution over the catalogue, so a copy freezes its price, window and grades
 * against every later refresh. This pass drops ONLY each WHOLE entry the
 * catalogue defines (operator ruling, 2026-09-24): an entry the catalogue does
 * not name is the operator's own, stays, and is reported once. It never edits a
 * field inside an entry and never touches the connection fields (a key, a
 * header, a baseUrl), so the corruption that keeps the walk out of
 * `models.providers` cannot happen here. Each removed row is kept, exactly as
 * written, for the dated sidecar.
 */
function dropCatalogueCopies(
  config: Record<string, unknown>,
  edits: Edit[],
  kept: string[],
  removed: RemovedModelRow[],
): void {
  const providers = (config as { models?: { providers?: unknown } }).models?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return;
  }
  for (const [provider, entry] of Object.entries(providers as Record<string, unknown>)) {
    const models = (entry as { models?: unknown } | null)?.models;
    if (!isCuratedProvider(provider) || !Array.isArray(models)) {
      continue;
    }
    // Walked from the end so splicing keeps the indexes valid; collected so the
    // sidecar lists them in file order.
    const fromThisProvider: RemovedModelRow[] = [];
    for (let i = models.length - 1; i >= 0; i--) {
      const id = (models[i] as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || !id.trim()) {
        continue;
      }
      const ref = `${provider}/${id}`;
      if (!catalogueNames(provider, id)) {
        kept.push(ref);
        continue;
      }
      edits.push({
        path: `models.providers.${provider}.models[${i}]`,
        before: ref,
        after: null,
        action: "drop",
        reason: "catalogue-copy",
      });
      fromThisProvider.unshift({ provider, row: models[i] });
      models.splice(i, 1);
    }
    removed.push(...fromThisProvider);
  }
}

/** The dated sidecar the removed rows are copied into before the config is written. */
export function removedModelRowsSidecarPath(stateDir: string, now: Date = new Date()): string {
  return path.join(stateDir, `player-one.removed-model-rows.${now.toISOString().slice(0, 10)}.json`);
}

/**
 * Keeps the removed rows, exactly as written, beside the config: appended to the
 * day's sidecar, so a second removal the same day adds to it rather than
 * replacing it. Written BEFORE the config, so a row is never lost with nothing
 * holding a copy.
 */
function keepRemovedModelRows(stateDir: string, rows: readonly RemovedModelRow[]): string {
  const file = removedModelRowsSidecarPath(stateDir);
  let earlier: RemovedModelRow[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { rows?: unknown };
    earlier = Array.isArray(parsed.rows) ? (parsed.rows as RemovedModelRow[]) : [];
  } catch {
    earlier = [];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = {
    note: "Model rows the boot routing check removed from 1p.json because the catalogue defines them.",
    rows: [...earlier, ...rows],
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  return file;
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
 * dropped. A key naming an account (`provider/model@account`) is dropped too:
 * a model's settings are looked up by its bare ref, which such a key never
 * matches. Keys on providers the catalogue does not curate are the operator's
 * own and are never touched.
 */
function migrateModelMapKeys(map: Record<string, unknown>, path: string, edits: Edit[]): void {
  for (const key of Object.keys(map)) {
    const slash = key.indexOf("/");
    if (slash <= 0) {
      continue;
    }
    const provider = key.slice(0, slash);
    const id = key.slice(slash + 1);
    if (
      !isCuratedProvider(provider) ||
      bundledProviderHasActivePerKeyModelList(provider) ||
      heldByPlayerOnePlan(provider, id)
    ) {
      continue;
    }
    // Asked before the row lookups: isCuratedModel takes any `<row>-...` id, an account at its end included.
    if (splitTrailingAuthProfile(key).profile) {
      delete map[key];
      edits.push({ path: `${path}[${key}]`, before: key, after: null, action: "drop", reason: "stale" });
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
function spellingOf(ref: string, configPath: string): boolean {
  const parsed = parsePinRef(ref, isChainSlotPath(configPath));
  return (
    parsed !== undefined && !parsed.unparsedBracket && curatedRowIdForSpelling(parsed.provider, parsed.id) !== undefined
  );
}

/** Why a pin was repointed: it is a spelling of a row, the catalogue named a successor, or it is no longer a row. */
function whyReplaced(before: string, configPath: string): string {
  const parsed = parsePinRef(before, isChainSlotPath(configPath));
  if (parsed && !parsed.unparsedBracket) {
    // A per-model setting key is logged by its key; the key and the pin share the ref shape.
    const rowId = curatedRowIdForSpelling(parsed.provider, parsed.id);
    if (rowId) {
      return `${parsed.id} is ${rowId}`;
    }
    const successor = curatedSuccessor(parsed.provider, parsed.id);
    if (successor) {
      return `superseded by ${successor}`;
    }
  }
  return "no longer a row; moved to the provider's recommended row";
}

/** The three passes over one config object, in place, and what they found. */
function planModelRoutingEdits(config: Record<string, any>): {
  edits: Edit[];
  kept: string[];
  removedRows: RemovedModelRow[];
} {
  const edits: Edit[] = [];
  const kept: string[] = [];
  const removedRows: RemovedModelRow[] = [];
  dropCatalogueCopies(config, edits, kept, removedRows);
  migrateModelSettingKeys(config, edits);
  walk(config, "", edits);
  return { edits, kept, removedRows };
}

/** Make `target` hold exactly `source`'s top-level keys: the object mutateConfigFile writes is the one it passed. */
function replaceContents(target: Record<string, any>, source: Record<string, any>): void {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, source);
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
}): Promise<ModelRoutingCheckResult> {
  const apply = params.apply ?? true;

  // READ AND COMPUTE OUTSIDE THE LOCK, THEN LOCK ONLY TO WRITE (#879). The
  // passes below walk the whole config against the catalogue, and at boot the
  // first walk pays the catalogue's cold start: seconds of CPU. Under the
  // shared config lock that held every other boot writer back, and one gave up
  // after its full wait ("held by model-routing-check for 7167 ms"). So: plan
  // on an unlocked read; a converged config (the common boot) never takes the
  // lock at all; otherwise take it, and apply the plan only if the fresh read
  // is the config it was computed from, re-planning (warm now) if another
  // writer changed it in between. mutateConfigFile still writes through the
  // one transaction, so the running runtime sees the rewritten pins (#139).
  // Fail-open: any error defers to the next boot.
  let edits: Edit[] = [];
  let kept: string[] = [];
  let removedRows: RemovedModelRow[] = [];
  let sidecar: string | undefined;
  try {
    const basis = composeAgentsIntoConfig(
      JSON.parse(await fs.promises.readFile(resolvePlayerOneConfigPath(), "utf-8")) as Record<string, any>,
    );
    const planned = structuredClone(basis);
    ({ edits, kept, removedRows } = planModelRoutingEdits(planned));
    let outcome: true | typeof SKIP_WRITE = SKIP_WRITE;
    if (edits.length > 0 && apply) {
      outcome = await mutateConfigFile(
        (config) => {
          if (isDeepStrictEqual(config, basis)) {
            // The config the plan was made from: take its result as it is.
            replaceContents(config, planned);
          } else {
            ({ edits, kept, removedRows } = planModelRoutingEdits(config));
            if (edits.length === 0) {
              return SKIP_WRITE;
            }
          }
          if (removedRows.length > 0) {
            sidecar = keepRemovedModelRows(params.stateDir, removedRows);
          }
          return true as const;
          // Generous lock budget: boot writers queue on the shared config lock.
        },
        { lockTimeoutMs: 60_000, label: "model-routing-check" },
      );
    }

    for (const edit of edits) {
      if (edit.action === "replace") {
        const kind = spellingOf(edit.before, edit.path) ? "pin" : "stale pin";
        const why = whyReplaced(edit.before, edit.path);
        params.logger.warn(`[model-routing] ${kind} ${edit.path}: ${edit.before} -> ${edit.after} (${why})`);
      } else if (edit.reason === "removed") {
        params.logger.warn(`[model-routing] withdrawn model ${edit.path}: ${edit.before} (dropped)`);
      } else if (edit.reason === "catalogue-copy") {
        params.logger.warn(`[model-routing] ${edit.before}: config copy dropped, the catalogue defines it`);
      } else {
        params.logger.warn(`[model-routing] stale pin ${edit.path}: ${edit.before} (dropped, no flagship available)`);
      }
    }

    if (sidecar) {
      params.logger.info(`[model-routing] kept a copy of ${removedRows.length} removed model row(s) in ${sidecar}`);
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
      if (!apply) {
        params.logger.info(`[model-routing] dry-run: ${edits.length} stale pin(s) found, not written`);
      }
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
