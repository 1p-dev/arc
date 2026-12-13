/**
 * Read the operator folders into a set of packages: trust, manifest, gateway
 * range and the skills the manifest's `forceLoad` names, each a refusal of
 * the whole package when it fails. Synchronous and called once per process
 * (state.ts): the folders are small and root-owned, and nothing a turn does
 * changes them.
 */

import fs from "node:fs";
import path from "node:path";
import { stripFrontmatter } from "../../agents/prompt/file-blocks.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import type { ProviderRouterCapabilities } from "../../agents/providers/router-provider.types.js";
import type { OperatorToolRole } from "../../agents/tools/policy/operator-tool-roles.js";
import { isWithin } from "../../canon/paths.js";
import { PLAYER_ONE_PLUGIN_MANIFEST_FILENAME } from "../../canon/plugin-manifest-filename.js";
import { satisfiesSemverRange } from "../../infra/semver-range.js";
import { normalizeProviderRouter } from "../manifest.js";
import { FORCE_LOAD_ADD_PREFIX, type OperatorForceLoad, parseOperatorExtensionManifest } from "./manifest.js";
import { operatorSkillLegs } from "./skills.js";
import { checkOperatorFolder, checkPackageTree } from "./trust.js";

/**
 * The largest SKILL.md a package may declare for a nano-* name in `forceLoad`.
 * Those files ride every agent's prompt, every coding harness's first prompt
 * and the Fast voice instructions, so their size is capped as prompt.md's was.
 */
export const FORCE_LOAD_SKILL_MAX_BYTES = 8 * 1024;

/**
 * The file a package used to add prompt text with. It is no longer read, and
 * a package that still ships it is refused rather than loaded without it: a
 * required package whose rules moved must fail closed, not run without them.
 */
const RETIRED_PROMPT_FILE = "prompt.md";
const SKILLS_DIR = "skills";
const SKILL_DATA_DIR = "skill-data";
const SKILL_FILE = "SKILL.md";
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
  /** The nano-* skills it ships that core force-loads wherever `nano-guard` is force-loaded, in declaration order. */
  forceLoadAdd: string[];
  /** The bundled skills it ships its own copy of, in declaration order. */
  forceLoadReplace: string[];
  /** Searchable skills root, when the package has one. */
  skillsDir: string | null;
  /** Load-only child skills root, when the package has one. */
  skillDataDir: string | null;
  /** The package carries an entry module, which the plugin loader loads as an operator plugin. */
  hasCode: boolean;
  /** Provider ids declared in `1p.plugin.json` `providers`. */
  providers?: string[];
  /** Provider ids declared in `1p.plugin.json` `providerReplaces`. */
  providerReplaces?: string[];
  /**
   * Router capabilities declared in `1p.plugin.json` `providerRouter`,
   * filtered strictly to providers declared in `providers`.
   */
  providerRouter?: Record<string, ProviderRouterCapabilities>;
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
  /**
   * Every skill name the image ships (operator-extensions/bundled.ts). Null
   * when the bundle cannot be read: the checks against it are then skipped,
   * and the caller says so.
   */
  bundledSkills: ReadonlySet<string> | null;
};

type PackageVerdict = { ok: true; pkg: OperatorExtension } | { ok: false; refusal: OperatorExtensionRefusal };

/** A nano-* file rides every prompt, so it is capped; any other declared name loads on demand. */
function oversized(name: string, bytes: number): boolean {
  return name.startsWith(FORCE_LOAD_ADD_PREFIX) && bytes > FORCE_LOAD_SKILL_MAX_BYTES;
}

/**
 * The fault in a package's `forceLoad`, or null. Every name it declares must
 * be a skill the package ships with a body, so a required package that lost a
 * file refuses to load instead of quietly running the bundled copy or nothing
 * (the resolver falls through to the next source on a miss). The body is
 * checked in the copy that is read: the resolver and the host rules take the
 * first non-empty SKILL.md, `skills/` before `skill-data/`, and never fall
 * back past one that holds only frontmatter. An added name must not be
 * bundled (shipping a bundled name is a replacement), and a replaced one must
 * be (a typo would replace nothing). A nano-* file is capped, because it
 * rides every prompt.
 */
function checkForceLoad(
  root: string,
  files: ReadonlySet<string>,
  forceLoad: OperatorForceLoad,
  bundledSkills: ReadonlySet<string> | null,
): string | null {
  if (bundledSkills) {
    const bundledAdd = forceLoad.add.find((name) => bundledSkills.has(name));
    if (bundledAdd) {
      return `forceLoad.add names the bundled skill "${bundledAdd}"; list it in forceLoad.replace`;
    }
    const unknownReplace = forceLoad.replace.find((name) => !bundledSkills.has(name));
    if (unknownReplace) {
      return `forceLoad.replace names "${unknownReplace}", which is not a bundled skill`;
    }
  }
  for (const name of [...forceLoad.add, ...forceLoad.replace]) {
    const shipped = [SKILLS_DIR, SKILL_DATA_DIR]
      .map((dir) => path.join(dir, name, SKILL_FILE))
      .filter((file) => files.has(file));
    let read: { file: string; content: string } | null = null;
    for (const file of shipped) {
      const bytes = fs.readFileSync(path.join(root, file));
      if (oversized(name, bytes.length)) {
        return `${file} is ${bytes.length} bytes, over ${FORCE_LOAD_SKILL_MAX_BYTES}`;
      }
      if (!read && bytes.length > 0) {
        read = { file, content: bytes.toString("utf8") };
      }
    }
    if (!read) {
      return `forceLoad names "${name}", but the package ships no ${SKILLS_DIR}/${name}/${SKILL_FILE} or ${SKILL_DATA_DIR}/${name}/${SKILL_FILE} with a body`;
    }
    if (!stripFrontmatter(read.content)) {
      return `forceLoad names "${name}", but ${read.file}, the copy that is read, has no body`;
    }
  }
  return null;
}

/**
 * The fault in a package's `forceLoad` that only the other packages can
 * cause, or null. The first package in id order to ship a name non-empty
 * supplies it everywhere, so when an earlier package ships a declared name,
 * its copy is the one that is read and must pass the same body and size
 * checks the declaring package's own copy did.
 */
function checkForceLoadAcrossPackages(pkg: OperatorExtension, earlier: readonly OperatorExtension[]): string | null {
  for (const name of [...pkg.forceLoadAdd, ...pkg.forceLoadReplace]) {
    const read = firstShippedCopy(earlier, name);
    if (!read) {
      continue;
    }
    const where = `forceLoad names "${name}", but the copy read first is ${read.file} in package "${read.id}"`;
    if (oversized(name, read.bytes.length)) {
      return `${where}, which is ${read.bytes.length} bytes, over ${FORCE_LOAD_SKILL_MAX_BYTES}`;
    }
    if (!stripFrontmatter(read.bytes.toString("utf8"))) {
      return `${where}, which has no body`;
    }
  }
  return null;
}

/** The first non-empty SKILL.md for the name, in the order the resolver and the host rules read them (skills.ts). */
function firstShippedCopy(
  packages: readonly OperatorExtension[],
  name: string,
): { id: string; file: string; bytes: Buffer } | null {
  for (const other of packages) {
    for (const leg of operatorSkillLegs([other], name)) {
      const file = path.join(leg.dir, SKILL_FILE);
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(file);
      } catch {
        continue;
      }
      if (bytes.length > 0) {
        return { id: other.id, file: path.relative(other.root, file), bytes };
      }
    }
  }
  return null;
}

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
  if (files.has(RETIRED_PROMPT_FILE)) {
    return refuse(
      `${RETIRED_PROMPT_FILE} is no longer read; ship a ${FORCE_LOAD_ADD_PREFIX}* skill and list it in forceLoad.add`,
      id,
    );
  }
  const forceLoadFault = checkForceLoad(root, files, verdict.manifest.forceLoad, opts.bundledSkills);
  if (forceLoadFault) {
    return refuse(forceLoadFault, id);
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
  // Lexical is enough: the trust walk refused every symlink in the package.
  const hasDir = (name: string) =>
    tree.files.some((file) => isWithin(path.join(root, name), path.join(root, file), { realpath: false }));
  const rawRecord = raw as Record<string, unknown>;
  const providers = Array.isArray(rawRecord.providers)
    ? rawRecord.providers.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean)
    : [];
  const providerReplaces = Array.isArray(rawRecord.providerReplaces)
    ? rawRecord.providerReplaces.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean)
    : [];
  const declaredProviderKeys = new Set(providers.map((providerId) => normalizeProviderId(providerId)).filter(Boolean));
  const rawProviderRouter = normalizeProviderRouter(rawRecord.providerRouter);
  let providerRouter: Record<string, ProviderRouterCapabilities> | undefined;
  if (rawProviderRouter && declaredProviderKeys.size > 0) {
    const filtered: Record<string, ProviderRouterCapabilities> = {};
    for (const [providerId, caps] of Object.entries(rawProviderRouter)) {
      if (declaredProviderKeys.has(normalizeProviderId(providerId))) {
        filtered[providerId] = caps;
      }
    }
    if (Object.keys(filtered).length > 0) {
      providerRouter = filtered;
    }
  }
  return {
    ok: true,
    pkg: {
      id,
      version,
      gatewayRange: gateway,
      root,
      forceLoadAdd: verdict.manifest.forceLoad.add,
      forceLoadReplace: verdict.manifest.forceLoad.replace,
      skillsDir: hasDir(SKILLS_DIR) ? path.join(root, SKILLS_DIR) : null,
      skillDataDir: hasDir(SKILL_DATA_DIR) ? path.join(root, SKILL_DATA_DIR) : null,
      hasCode: tree.files.some((file) => CODE_ENTRY.test(file)),
      ...(providers.length > 0 ? { providers } : {}),
      ...(providerReplaces.length > 0 ? { providerReplaces } : {}),
      ...(providerRouter ? { providerRouter } : {}),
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
 * id, so the host rules it feeds are byte-stable across boots, and a package
 * whose declared skill an earlier package supplies without a body is refused.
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
  // In id order, against the packages kept so far: a refused package's files
  // are never read, and a package can only be shadowed by an earlier one.
  const kept: OperatorExtension[] = [];
  for (const pkg of packages) {
    const fault = checkForceLoadAcrossPackages(pkg, kept);
    if (fault) {
      refused.push({ path: pkg.root, id: pkg.id, reason: fault });
      continue;
    }
    kept.push(pkg);
  }
  return { dirs: opts.dirs, packages: kept, refused };
}
