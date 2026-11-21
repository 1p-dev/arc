import { execFile } from "node:child_process";
import { CODEX_HARNESS } from "../../canon/harnesses/index.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { CODEX_BASE_INSTRUCTIONS } from "./codex-base-instructions.js";

/**
 * The model catalogue a routed Codex reads (`model_catalog_json`, `codex-endpoint-home.ts`).
 *
 * Codex knows a model's window, efforts, tools and instructions only from its catalogue: the one its release bundles,
 * or the one its own login fetches, and a provider of Arc's fetches none. A served model newer than the release
 * (GPT-6.2 Sol on Codex 0.156.1) ran on fallback metadata, a 272k window and no efforts, so Arc's effort default was
 * refused and the warning "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata" reached the
 * operator at the head of Codex's answer (roll 133 on mai).
 *
 * A catalogue given in the config replaces the bundled one (`models_manager`, `codex-rs/model-provider/src/provider.rs`
 * at rust-v0.156.1), so this one is Codex's own bundled catalogue, printed by the Codex the pinned codex-acp runs
 * (`codex debug models --bundled`) once per gateway process, with an entry added for each served model Codex does not
 * know. A model it knows keeps its own entry, its tools and instructions included, as before. No model Codex does not
 * know means no catalogue at all, and so does a bundled catalogue that cannot be read: Codex then runs as it did.
 */

/** The catalogue's file in the Codex home. */
export const CODEX_MODEL_CATALOG_FILE = "arc-models.json";

/** One model as Codex's catalogue describes it (`ModelInfo`, `codex-rs/protocol/src/openai_models.rs`). */
export type CodexCatalogModel = Record<string, unknown> & { slug: string };

/** The window Codex gives a model it does not know (`model_info_from_slug`), for a served model whose row states none. */
const CODEX_FALLBACK_WINDOW = 272_000;

/** The namespace Codex strips before its second lookup: a plain provider id (`find_model_by_namespaced_suffix`). */
const CODEX_NAMESPACE = /^[A-Za-z0-9_-]+$/u;

/**
 * Whether Codex finds `id` in `catalogue` by its own lookup: the model whose slug is a prefix of it, retried once
 * without a namespace (`construct_model_info_from_candidates`, `codex-rs/models-manager/src/manager.rs`).
 */
export function codexKnowsModel(id: string, catalogue: readonly CodexCatalogModel[]): boolean {
  const slash = id.indexOf("/");
  const namespaced = slash > 0 && slash === id.lastIndexOf("/") && CODEX_NAMESPACE.test(id.slice(0, slash));
  const names = namespaced ? [id, id.slice(slash + 1)] : [id];
  return names.some((name) => catalogue.some((model) => name.startsWith(model.slug)));
}

/** Arc's effort levels as Codex names them: off is Codex's `none`, and `adaptive` names no Codex effort. */
function codexEffort(level: string): string | undefined {
  return level === "off" ? "none" : level === "adaptive" ? undefined : level;
}

/**
 * A served model Codex does not know, as its catalogue describes one. What the row says: `context_window` and
 * `max_context_window` from its window; `supported_reasoning_levels` and `default_reasoning_level` from its effort;
 * and from its output cap, which Codex has no field for, `auto_compact_token_limit`, so Codex compacts while a whole
 * reply still fits. Everything else is what Codex gives a model it does not know (`model_info_from_slug`,
 * `codex-rs/models-manager/src/model_info.rs`), which is how it ran these models before, its instructions included
 * (`codex-base-instructions.ts`).
 */
export function codexModelCatalogEntry(
  model: HarnessEndpointModels["served"][number],
  priority: number,
): CodexCatalogModel {
  const efforts = (model.effort?.levels ?? []).map(codexEffort).filter((effort): effort is string => !!effort);
  const rowDefault = model.effort?.default ? codexEffort(model.effort.default) : undefined;
  const defaultEffort = rowDefault && efforts.includes(rowDefault) ? rowDefault : undefined;
  const window = model.contextWindow ?? CODEX_FALLBACK_WINDOW;
  // Room for a whole reply only beside the row's own window: on Codex's fallback window, Codex's own default.
  const cap = model.contextWindow ? model.maxTokens : undefined; // secret-scan-ok: a model's output limit
  return {
    slug: model.id,
    display_name: model.id,
    description: null,
    ...(defaultEffort ? { default_reasoning_level: defaultEffort } : {}),
    supported_reasoning_levels: efforts.map((effort) => ({ effort, description: effort })),
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority,
    availability_nux: null,
    upgrade: null,
    base_instructions: CODEX_BASE_INSTRUCTIONS,
    include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
    default_reasoning_summary: "auto",
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: null,
    truncation_policy: { mode: "bytes", limit: 10_000 },
    context_window: window,
    max_context_window: window,
    ...(cap && cap < window ? { auto_compact_token_limit: window - cap } : {}),
    experimental_supported_tools: [],
  };
}

/**
 * Codex's catalogue for the session: its bundled models as they are, then each served model it does not know, the
 * session's own first. Undefined when Codex knows every served model or its bundled catalogue is not in hand.
 */
export function renderCodexModelCatalog(
  models: HarnessEndpointModels | undefined,
  bundled: readonly CodexCatalogModel[] | undefined,
): string | undefined {
  if (!bundled || bundled.length === 0) {
    return undefined;
  }
  const unknown = (models?.served ?? []).filter((model) => !codexKnowsModel(model.id, bundled));
  if (unknown.length === 0) {
    return undefined;
  }
  const ordered = [
    ...unknown.filter((model) => model.id === models?.main),
    ...unknown.filter((model) => model.id !== models?.main),
  ];
  const added = ordered.map((model, index) => codexModelCatalogEntry(model, index));
  return `${JSON.stringify({ models: [...bundled, ...added] })}\n`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The models of a catalogue Codex printed, when every one is a model Codex would take back: a slug and its
 * instructions (Codex refuses a catalogue model with none). Undefined for anything else.
 */
export function parseCodexCatalogue(text: string | undefined): CodexCatalogModel[] | undefined {
  const start = text?.indexOf("{") ?? -1;
  if (!text || start < 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
  } catch {
    return undefined;
  }
  const models = isRecord(parsed) ? parsed.models : undefined;
  const takes = (model: unknown): model is CodexCatalogModel =>
    isRecord(model) &&
    typeof model.slug === "string" &&
    model.slug.length > 0 &&
    ((typeof model.base_instructions === "string" && model.base_instructions.length > 0) ||
      (isRecord(model.model_messages) && typeof model.model_messages.instructions_template === "string"));
  return Array.isArray(models) && models.length > 0 && models.every(takes) ? models : undefined;
}

/** What the pinned codex-acp's Codex prints as its bundled catalogue; undefined when it cannot be run. */
export function printCodexBundledCatalogue(): Promise<string | undefined> {
  const { adapter } = CODEX_HARNESS.acp;
  return new Promise((resolve) => {
    execFile(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["-y", `${adapter.package}@${adapter.version}`, "cli", "debug", "models", "--bundled"],
      // Long enough for a first install of the package the session itself runs next, which a kill could leave torn.
      { timeout: 180_000, maxBuffer: 32 * 1024 * 1024, shell: process.platform === "win32" },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

/**
 * The gateway process's one reading of Codex's bundled catalogue, shared by every Codex start, a failure included:
 * printed afresh in each process, since npx may run a newer Codex of the pin's range after a restart, and never
 * printed twice at once. Undefined when it cannot be read; Codex then runs on its own catalogue.
 */
let bundled: Promise<CodexCatalogModel[] | undefined> | undefined;

export function readCodexBundledCatalogue(
  print: () => Promise<string | undefined> = printCodexBundledCatalogue,
): Promise<CodexCatalogModel[] | undefined> {
  bundled ??= print().then(parseCodexCatalogue, () => undefined);
  return bundled;
}

/** Forget the process's reading, for tests. */
export function resetCodexBundledCatalogueForTests(): void {
  bundled = undefined;
}
