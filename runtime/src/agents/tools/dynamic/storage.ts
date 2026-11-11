/**
 * Dynamic-tool definitions on disk.
 *
 * Layout, under the canon's state dir (never a literal path -- instances lay
 * out their filesystems differently):
 *   <stateDir>/dynamic-tools/<tool_name>/
 *     definition.json       -- the whole spec
 *     handler.js            -- reserved (v2)
 *     README.md             -- optional, human notes
 *
 * `storage.ts` handles read/list/write/delete. Separate from the executor
 * so tests can stub storage without touching disk.
 */

import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { writeTextFileAtomicSync } from "../../../infra/json-file.js";
import { validateDefinition, type DynamicToolDefinition } from "./schema.js";

function rootDir(): string {
  return path.join(resolvePlayerOneStateDir(), "dynamic-tools");
}

function toolDir(name: string): string {
  return path.join(rootDir(), name);
}

function definitionPath(name: string): string {
  return path.join(toolDir(name), "definition.json");
}

export async function ensureRootDir(): Promise<void> {
  await fsp.mkdir(rootDir(), { recursive: true });
}

/** Read and parse a single definition, or null if missing / corrupt. */
export async function readDefinition(name: string): Promise<DynamicToolDefinition | null> {
  try {
    const raw = await fsp.readFile(definitionPath(name), "utf-8");
    const parsed = JSON.parse(raw) as DynamicToolDefinition;
    return parsed;
  } catch {
    return null;
  }
}

/** Synchronous read for use in registrar boot path. */
export function readDefinitionSync(name: string): DynamicToolDefinition | null {
  try {
    const raw = fs.readFileSync(definitionPath(name), "utf-8");
    return JSON.parse(raw) as DynamicToolDefinition;
  } catch {
    return null;
  }
}

/** List all definitions currently on disk (including retired ones). */
export async function listDefinitions(): Promise<DynamicToolDefinition[]> {
  await ensureRootDir();
  const root = rootDir();
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch {
    return [];
  }
  const out: DynamicToolDefinition[] = [];
  for (const name of entries) {
    const def = await readDefinition(name);
    if (def && def.name === name) {
      out.push(def);
    }
  }
  return out;
}

/** Synchronous list for boot-time registrar scan. */
export function listDefinitionsSync(): DynamicToolDefinition[] {
  try {
    fs.mkdirSync(rootDir(), { recursive: true });
  } catch {
    // fall through
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(rootDir());
  } catch {
    return [];
  }
  const out: DynamicToolDefinition[] = [];
  for (const name of entries) {
    const def = readDefinitionSync(name);
    if (def && def.name === name) {
      out.push(def);
    }
  }
  return out;
}

export async function writeDefinition(def: DynamicToolDefinition): Promise<void> {
  const validation = validateDefinition(def);
  if (!validation.valid) {
    const msg = validation.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    throw new Error(`definition invalid: ${msg}`);
  }
  await fsp.mkdir(toolDir(def.name), { recursive: true });
  await fsp.writeFile(definitionPath(def.name), JSON.stringify(def, null, 2) + "\n", "utf-8");
}

/**
 * Write back a definition that is already on disk, synchronously, for a boot
 * migration that moves one of its fields. Unlike `writeDefinition` it is not
 * validated: a definition an older build wrote may not pass a rule added since,
 * and a migration must still be able to carry it. The file is replaced whole or
 * not at all, and keeps its mode.
 */
export function rewriteDefinitionSync(def: DynamicToolDefinition): void {
  const target = definitionPath(def.name);
  const mode = fs.statSync(target).mode & 0o777;
  writeTextFileAtomicSync(target, JSON.stringify(def, null, 2) + "\n", { mode });
}

/**
 * Soft-retire a tool by writing `retiredAt`. The definition remains on disk
 * so audit logs can still be resolved to a name; the registrar refuses to
 * register retired tools.
 */
export async function retireDefinition(name: string, at: string = new Date().toISOString()): Promise<boolean> {
  const def = await readDefinition(name);
  if (!def) {
    return false;
  }
  if (def.retiredAt) {
    return true;
  }
  def.retiredAt = at;
  await writeDefinition(def);
  return true;
}

/** Fully remove a definition (and its directory). Prefer retire over delete. */
export async function hardDeleteDefinition(name: string): Promise<boolean> {
  try {
    await fsp.rm(toolDir(name), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Read optional README.md for a tool (human notes). */
export async function readReadme(name: string): Promise<string | null> {
  try {
    return await fsp.readFile(path.join(toolDir(name), "README.md"), "utf-8");
  } catch {
    return null;
  }
}
