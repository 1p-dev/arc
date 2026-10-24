/**
 * Read the operator folders into a set of packages: trust, manifest, gateway
 * range and prompt, each a refusal of the whole package when it fails.
 * Synchronous and called once per process (state.ts): the folders are small
 * and root-owned, and nothing a turn does changes them.
 */

import fs from "node:fs";
import path from "node:path";
import type { OperatorToolRole } from "../../agents/tools/policy/operator-tool-roles.js";
import { PLAYER_ONE_PLUGIN_MANIFEST_FILENAME } from "../../canon/plugin-manifest-filename.js";
import { satisfiesSemverRange } from "../../infra/semver-range.js";
import { parseOperatorExtensionManifest } from "./manifest.js";
import { checkOperatorFolder, checkPackageTree } from "./trust.js";

/** The prompt text one package may add to every agent's system prompt. */
export const OPERATOR_PROMPT_MAX_BYTES = 8 * 1024;

const PROMPT_FILE = "prompt.md";
const SKILLS_DIR = "skills";
const SKILL_DATA_DIR = "skill-data";
const CONFIG_FILE = "config.json";
const CODE_ENTRY = /^(index\.(c?js|mjs|ts)|package\.json)$/;

/**
 * A build that is not a release: the unstamped `0.0.0` sentinel, or a dev
 * stamp on it (`0.0.0-a2a.<sha>`). Nothing can be range-checked against it.
 */
const UNRELEASED_GATEWAY_VERSION = /^v?0\.0\.0(?:[-+].*)?$/;

export type OperatorExtension = {
  id: string;
  version: string;
  gatewayRange: string;
  /** Absolute package folder. */
  root: string;
  /** The package's prompt text, trimmed, or null when it ships none. */
  prompt: string | null;
  /** Searchable skills root, when the package has one. */
  skillsDir: string | null;
  /** Load-only child skills root, when the package has one. */
  skillDataDir: string | null;
  /** The package carries an entry module, which the plugin loader loads as an operator plugin. */
  hasCode: boolean;
  /** The roles its manifest grants the code's tools to; undefined means every operator tool role. */
  toolRoles?: OperatorToolRole[];
  /** The package's own config.json for its code, when it ships one. Tenant plugin config never applies. */
  config?: Record<string, unknown> | null;
  /** False when the gateway build carries no version to check the range against. */
  rangeChecked: boolean;
};

export type OperatorExtensionRefusal = { path: string; id?: string; reason: string };

export type OperatorExtensionSet = {
  dirs: string[];
  packages: OperatorExtension[];
  refused: OperatorExtensionRefusal[];
};

export type LoadOptions = {
  dirs: string[];
  gatewayVersion: string;
  /** The uid that must own everything; root on a real install, the test's own uid in tests. */
  trustedUid: number;
};

type PackageVerdict = { ok: true; pkg: OperatorExtension } | { ok: false; refusal: OperatorExtensionRefusal };

function loadPackage(root: string, opts: LoadOptions): PackageVerdict {
  const refuse = (reason: string, id?: string): PackageVerdict => ({ ok: false, refusal: { path: root, id, reason } });
  const tree = checkPackageTree(root, opts.trustedUid);
  if (!tree.ok) {
    return refuse(tree.reason);
  }
  const files = new Set(tree.files);
  if (!files.has(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME)) {
    return refuse(`no ${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME), "utf8"));
  } catch {
    return refuse(`${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME} is not valid JSON`);
  }
  const verdict = parseOperatorExtensionManifest(raw);
  if (!verdict.ok) {
    return refuse(verdict.reason);
  }
  const { id, version, gateway, toolRoles } = verdict.manifest;
  const rangeChecked = !UNRELEASED_GATEWAY_VERSION.test(opts.gatewayVersion.trim());
  if (rangeChecked && !satisfiesSemverRange(opts.gatewayVersion, gateway)) {
    return refuse(`needs gateway ${gateway}, this is ${opts.gatewayVersion}`, id);
  }
  let prompt: string | null = null;
  if (files.has(PROMPT_FILE)) {
    const bytes = fs.readFileSync(path.join(root, PROMPT_FILE));
    if (bytes.length > OPERATOR_PROMPT_MAX_BYTES) {
      return refuse(`${PROMPT_FILE} is ${bytes.length} bytes, over ${OPERATOR_PROMPT_MAX_BYTES}`, id);
    }
    prompt = bytes.toString("utf8").replace(/\r\n/g, "\n").trim() || null;
  }
  let config: Record<string, unknown> | null = null;
  if (files.has(CONFIG_FILE)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(root, CONFIG_FILE), "utf8"));
    } catch {
      return refuse(`${CONFIG_FILE} is not valid JSON`, id);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return refuse(`${CONFIG_FILE} is not a JSON object`, id);
    }
    config = parsed as Record<string, unknown>;
  }
  const hasDir = (name: string) => tree.files.some((file) => file.startsWith(`${name}${path.sep}`));
  return {
    ok: true,
    pkg: {
      id,
      version,
      gatewayRange: gateway,
      root,
      prompt,
      skillsDir: hasDir(SKILLS_DIR) ? path.join(root, SKILLS_DIR) : null,
      skillDataDir: hasDir(SKILL_DATA_DIR) ? path.join(root, SKILL_DATA_DIR) : null,
      hasCode: tree.files.some((file) => CODE_ENTRY.test(file)),
      ...(toolRoles ? { toolRoles } : {}),
      config,
      rangeChecked,
    },
  };
}

/**
 * Every package in every folder, in folder order then name order. A missing
 * folder is normal (no operator extensions); an untrusted one refuses all it
 * holds. The first package to claim an id keeps it. The result is sorted by
 * id, so the prompt text it feeds is byte-stable across boots.
 */
export function loadOperatorExtensions(opts: LoadOptions): OperatorExtensionSet {
  const packages: OperatorExtension[] = [];
  const refused: OperatorExtensionRefusal[] = [];
  const claimed = new Set<string>();
  for (const dir of opts.dirs) {
    const folder = checkOperatorFolder(dir, opts.trustedUid);
    if (!folder.ok) {
      if (folder.reason !== "missing") {
        refused.push({ path: dir, reason: `operator folder ${folder.reason}` });
      }
      continue;
    }
    let names: string[];
    try {
      names = fs.readdirSync(dir).toSorted();
    } catch {
      refused.push({ path: dir, reason: "operator folder unreadable" });
      continue;
    }
    for (const name of names) {
      const verdict = loadPackage(path.join(dir, name), opts);
      if (!verdict.ok) {
        refused.push(verdict.refusal);
        continue;
      }
      if (claimed.has(verdict.pkg.id)) {
        refused.push({ path: verdict.pkg.root, id: verdict.pkg.id, reason: "duplicate id" });
        continue;
      }
      claimed.add(verdict.pkg.id);
      packages.push(verdict.pkg);
    }
  }
  packages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { dirs: opts.dirs, packages, refused };
}
