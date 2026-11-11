// The compactor's instruction TEXT, kept outside the compiled bundle.
//
// Operator decision 2026-08-05: the wording must be hand-editable without a
// rebuild. It lives in assets/compaction/*.txt and is read at render time; the
// grammar that VALIDATES what comes back stays in TypeScript, in
// compaction-prompt.ts. That split is the point -- prose is editable, contracts
// are not.
//
// Anything a validator also depends on is injected as a {PLACEHOLDER} rather
// than typed into the file, so the two can never drift: edit the eight headings
// in the .txt and every checkpoint would fail validateCheckpointStructure while
// looking perfectly reasonable in the file.
//
// Deliberately NOT cached, unlike engram/base-prompt.ts. Caching would mean a
// hand-edit needed a process restart to take effect, which is most of what the
// operator asked to avoid. A compaction is a seconds-scale operation that reads
// a few KB here, so the read is free at this frequency.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}agents${path.sep}`);

export const COMPACTION_ASSET_DIR = path.join("assets", "compaction");

export const COMPACTION_PROMPT_ASSET_FILENAMES = [
  "checkpoint-instructions.md",
  "variant-initial.md",
  "variant-update.md",
  "variant-split-turn.md",
  "summary-focus.md",
  "cache-call-instruction.md",
] as const;

export type CompactionPromptAssetFilename = (typeof COMPACTION_PROMPT_ASSET_FILENAMES)[number];

/**
 * Only UPPER_SNAKE names are placeholders.
 *
 * The template contains a literal citation example --
 * `{"fromEntryId":"...","toEntryId":"..."}` -- which must survive to the model
 * untouched. Restricting the pattern to upper-case identifiers is what keeps
 * that JSON out of substitution, so do not widen it.
 */
const PLACEHOLDER_PATTERN = /\{([A-Z][A-Z0-9_]*)\}/gu;

export function compactionAssetRelativePaths(filename: CompactionPromptAssetFilename): {
  source: string;
  dist: string;
} {
  const source = path.join(COMPACTION_ASSET_DIR, filename);
  return { source, dist: path.join("dist", source) };
}

export function readCompactionPromptAssetFromRoot(
  packageRoot: string,
  filename: CompactionPromptAssetFilename,
  options: { preferDist?: boolean } = {},
): string {
  const paths = compactionAssetRelativePaths(filename);
  const order = options.preferDist === true ? [paths.dist, paths.source] : [paths.source, paths.dist];
  for (const relativePath of order) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(packageRoot, relativePath), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const trimmed = text.replace(/^﻿/u, "").trim();
    if (!trimmed) {
      throw new Error(`compaction_prompt_asset_empty:${filename}`);
    }
    return trimmed;
  }
  throw new Error(`compaction_prompt_asset_unavailable:${filename}`);
}

export function readCompactionPromptAsset(filename: CompactionPromptAssetFilename): string {
  const packageRoot = resolvePlayerOnePackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("compaction_prompt_asset_package_root_unavailable");
  }
  return readCompactionPromptAssetFromRoot(packageRoot, filename, {
    preferDist: !RUNNING_FROM_SOURCE,
  });
}

/** Placeholder names the template uses, in first-appearance order. */
export function templatePlaceholders(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1] ?? ""))];
}

/**
 * Substitute {PLACEHOLDER} values into a template.
 *
 * Strict in both directions, and deliberately so. A template missing a
 * placeholder has silently dropped a structural instruction -- delete
 * {CHECKPOINT_HEADINGS} and the model is never told the headings, so every
 * checkpoint it returns fails validation for reasons the file gives no hint of.
 * An unknown placeholder is a typo that would otherwise reach the model as
 * literal braces. Both fail loudly, naming the token.
 */
export function renderPromptTemplate(params: {
  template: string;
  values: Readonly<Record<string, string>>;
  label: string;
}): string {
  const present = new Set(templatePlaceholders(params.template));
  const expected = Object.keys(params.values);

  const unknown = [...present].filter((name) => !expected.includes(name)).toSorted();
  if (unknown.length > 0) {
    throw new Error(`compaction_prompt_template_unknown_placeholder:${params.label}:${unknown.join(",")}`);
  }
  const missing = expected.filter((name) => !present.has(name)).toSorted();
  if (missing.length > 0) {
    throw new Error(`compaction_prompt_template_missing_placeholder:${params.label}:${missing.join(",")}`);
  }

  const substituted = params.template.replaceAll(
    PLACEHOLDER_PATTERN,
    (match, name: string) => params.values[name] ?? match,
  );

  // A placeholder that resolves to nothing (no additional instructions) leaves
  // its own blank line behind. Collapse the gap so the prompt reads the same
  // whether or not the optional blocks are present. No existing rendering has a
  // deliberate triple newline, so this is a no-op everywhere else.
  return substituted.replaceAll(/\n{3,}/gu, "\n\n").trim();
}
