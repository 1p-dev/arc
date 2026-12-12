import fs from "node:fs";
import path from "node:path";
import {
  describeMailCarryingHookMapping,
  formatTrustedMappingHookId,
  isMailHookPayload,
} from "../canon/outside-relay-targets.js";
import { isWithin } from "../canon/paths.js";
import { CONFIG_PATH, type HookMappingConfig, type HooksConfig } from "../config/config.js";
import { importFileModule, resolveFunctionModuleExport } from "../hooks/module-loader.js";
import type { HookMessageChannel } from "./hooks.js";

export type HookMappingResolved = {
  id: string;
  /** True only when the mapping declared an explicit `id` (never positional `mapping-N`). */
  hasExplicitId: boolean;
  /** True when the mapping is the Gmail preset or carries/may carry mail (never stamped as a trusted hookSourceId). */
  carriesMail?: boolean;
  matchPath?: string;
  matchSource?: string;
  action: "wake" | "agent" | "notify";
  wakeMode?: "now" | "next-sentry";
  name?: string;
  agentId?: string;
  projectId?: string;
  sessionKey?: string;
  messageTemplate?: string;
  textTemplate?: string;
  deliver?: boolean;
  allowUnsafeExternalContent?: boolean;
  channel?: HookMessageChannel;
  to?: string;
  accountId?: string;
  model?: string;
  thinking?: string;
  timeoutSeconds?: number;
  transform?: HookMappingTransformResolved;
};

export type HookMappingTransformResolved = {
  modulePath: string;
  exportName?: string;
};

export type HookMappingContext = {
  payload: Record<string, unknown>;
  headers: Record<string, string>;
  url: URL;
  path: string;
};

export type HookAction =
  | {
      kind: "wake";
      text: string;
      mode: "now" | "next-sentry";
    }
  | {
      kind: "agent";
      message: string;
      name?: string;
      agentId?: string;
      projectId?: string;
      wakeMode: "now" | "next-sentry";
      sessionKey?: string;
      deliver?: boolean;
      allowUnsafeExternalContent?: boolean;
      channel?: HookMessageChannel;
      to?: string;
      model?: string;
      thinking?: string;
      timeoutSeconds?: number;
    }
  | {
      // Lightweight relay (gap G8): deliver a rendered message straight to a
      // channel, no agent turn and no flow.
      kind: "notify";
      message: string;
      channel?: HookMessageChannel;
      to?: string;
      accountId?: string;
    };

export type HookMappingResult =
  | { ok: true; action: HookAction; mappingId?: string }
  | { ok: true; action: null; skipped: true }
  | { ok: false; error: string };

const hookPresetMappings: Record<string, HookMappingConfig[]> = {
  gmail: [
    {
      id: "gmail",
      match: { path: "gmail" },
      action: "agent",
      wakeMode: "now",
      name: "Gmail",
      sessionKey: "hook:gmail:{{messages[0].id}}",
      messageTemplate:
        "New email from {{messages[0].from}}\nSubject: {{messages[0].subject}}\n{{messages[0].snippet}}\n{{messages[0].body}}",
    },
  ],
};

const transformCache = new Map<string, HookTransformFn>();

type HookTransformResult = Partial<{
  kind: HookAction["kind"];
  text: string;
  mode: "now" | "next-sentry";
  message: string;
  agentId: string;
  wakeMode: "now" | "next-sentry";
  name: string;
  sessionKey: string;
  deliver: boolean;
  allowUnsafeExternalContent: boolean;
  channel: HookMessageChannel;
  to: string;
  accountId: string;
  model: string;
  thinking: string;
  timeoutSeconds: number;
}> | null;

type HookTransformFn = (ctx: HookMappingContext) => HookTransformResult | Promise<HookTransformResult>;

export function resolveHookMappings(hooks?: HooksConfig, opts?: { configDir?: string }): HookMappingResolved[] {
  const presets = hooks?.presets ?? [];
  const gmailAllowUnsafe = hooks?.gmail?.allowUnsafeExternalContent;
  const mappings: Array<{ config: HookMappingConfig; fromMailPreset: boolean }> = [];
  if (hooks?.mappings) {
    mappings.push(...hooks.mappings.map((config) => ({ config, fromMailPreset: false })));
  }
  for (const preset of presets) {
    const presetMappings = hookPresetMappings[preset];
    if (!presetMappings) {
      continue;
    }
    if (preset === "gmail" && typeof gmailAllowUnsafe === "boolean") {
      mappings.push(
        ...presetMappings.map((mapping) => ({
          config: {
            ...mapping,
            allowUnsafeExternalContent: gmailAllowUnsafe,
          },
          fromMailPreset: true,
        })),
      );
      continue;
    }
    mappings.push(...presetMappings.map((config) => ({ config, fromMailPreset: preset === "gmail" })));
  }
  if (mappings.length === 0) {
    return [];
  }

  const configDir = path.resolve(opts?.configDir ?? path.dirname(CONFIG_PATH));
  const transformsRootDir = path.join(configDir, "hooks", "transforms");
  const transformsDir = resolveOptionalContainedPath(transformsRootDir, hooks?.transformsDir, "Hook transformsDir");

  return mappings.map((entry, index) =>
    normalizeHookMapping(entry.config, index, transformsDir, hooks, entry.fromMailPreset),
  );
}

export async function applyHookMappings(
  mappings: HookMappingResolved[],
  ctx: HookMappingContext,
): Promise<HookMappingResult | null> {
  if (mappings.length === 0) {
    return null;
  }
  for (const mapping of mappings) {
    if (!mappingMatches(mapping, ctx)) {
      continue;
    }

    const base = buildActionFromMapping(mapping, ctx);
    if (!base.ok) {
      return base;
    }

    let override: HookTransformResult = null;
    if (mapping.transform) {
      const transform = await loadTransform(mapping.transform);
      override = await transform(ctx);
      if (override === null) {
        return { ok: true, action: null, skipped: true };
      }
    }

    if (!base.action) {
      return { ok: true, action: null, skipped: true };
    }
    const merged = mergeAction(base.action, override, mapping.action);
    if (!merged.ok || merged.action === null) {
      return merged;
    }
    const mappingId =
      mapping.hasExplicitId && !mapping.carriesMail && !isMailHookPayload(ctx.payload)
        ? formatTrustedMappingHookId(mapping.id)
        : undefined;
    return { ...merged, ...(mappingId ? { mappingId } : {}) };
  }
  return null;
}

function normalizeHookMapping(
  mapping: HookMappingConfig,
  index: number,
  transformsDir: string,
  hooks?: HooksConfig,
  fromMailPreset = false,
): HookMappingResolved {
  const explicitId = mapping.id?.trim() || "";
  const id = explicitId || `mapping-${index + 1}`;
  const hasExplicitId = explicitId.length > 0;
  const carriesMail = fromMailPreset || describeMailCarryingHookMapping(mapping, hooks) !== null;
  const matchPath = normalizeMatchPath(mapping.match?.path);
  const matchSource = mapping.match?.source?.trim();
  const action = mapping.action ?? "agent";
  const wakeMode = mapping.wakeMode ?? "now";
  const transform = mapping.transform
    ? {
        modulePath: resolveContainedPath(transformsDir, mapping.transform.module, "Hook transform"),
        exportName: mapping.transform.export?.trim() || undefined,
      }
    : undefined;

  return {
    id,
    hasExplicitId,
    ...(carriesMail ? { carriesMail: true } : {}),
    matchPath,
    matchSource,
    action,
    wakeMode,
    name: mapping.name,
    agentId: mapping.agentId?.trim() || undefined,
    projectId: mapping.projectId?.trim() || undefined,
    sessionKey: mapping.sessionKey,
    messageTemplate: mapping.messageTemplate,
    textTemplate: mapping.textTemplate,
    deliver: mapping.deliver,
    allowUnsafeExternalContent: mapping.allowUnsafeExternalContent,
    channel: mapping.channel,
    to: mapping.to,
    accountId: mapping.accountId,
    model: mapping.model,
    thinking: mapping.thinking,
    timeoutSeconds: mapping.timeoutSeconds,
    transform,
  };
}

function mappingMatches(mapping: HookMappingResolved, ctx: HookMappingContext) {
  if (mapping.matchPath) {
    if (mapping.matchPath !== normalizeMatchPath(ctx.path)) {
      return false;
    }
  }
  if (mapping.matchSource) {
    const source = typeof ctx.payload.source === "string" ? ctx.payload.source : undefined;
    if (!source || source !== mapping.matchSource) {
      return false;
    }
  }
  return true;
}

function buildActionFromMapping(mapping: HookMappingResolved, ctx: HookMappingContext): HookMappingResult {
  if (mapping.action === "wake") {
    const text = renderTemplate(mapping.textTemplate ?? "", ctx);
    return {
      ok: true,
      action: {
        kind: "wake",
        text,
        mode: mapping.wakeMode ?? "now",
      },
    };
  }
  if (mapping.action === "notify") {
    const message = renderTemplate(mapping.messageTemplate ?? mapping.textTemplate ?? "", ctx);
    return {
      ok: true,
      action: {
        kind: "notify",
        message,
        channel: mapping.channel,
        to: renderOptional(mapping.to, ctx),
        accountId: renderOptional(mapping.accountId, ctx),
      },
    };
  }
  const message = renderTemplate(mapping.messageTemplate ?? "", ctx);
  return {
    ok: true,
    action: {
      kind: "agent",
      message,
      name: renderOptional(mapping.name, ctx),
      agentId: mapping.agentId,
      projectId: mapping.projectId,
      wakeMode: mapping.wakeMode ?? "now",
      sessionKey: renderOptional(mapping.sessionKey, ctx),
      deliver: mapping.deliver,
      allowUnsafeExternalContent: mapping.allowUnsafeExternalContent,
      channel: mapping.channel,
      to: renderOptional(mapping.to, ctx),
      model: renderOptional(mapping.model, ctx),
      thinking: renderOptional(mapping.thinking, ctx),
      timeoutSeconds: mapping.timeoutSeconds,
    },
  };
}

function mergeAction(
  base: HookAction,
  override: HookTransformResult,
  defaultAction: "wake" | "agent" | "notify",
): HookMappingResult {
  if (!override) {
    return validateAction(base);
  }
  const kind = override.kind ?? base.kind ?? defaultAction;
  if (kind === "wake") {
    const baseWake = base.kind === "wake" ? base : undefined;
    const text = typeof override.text === "string" ? override.text : (baseWake?.text ?? "");
    const mode = override.mode === "next-sentry" ? "next-sentry" : (baseWake?.mode ?? "now");
    return validateAction({ kind: "wake", text, mode });
  }
  if (kind === "notify") {
    const baseNotify = base.kind === "notify" ? base : undefined;
    const message = typeof override.message === "string" ? override.message : (baseNotify?.message ?? "");
    return validateAction({
      kind: "notify",
      message,
      channel: override.channel ?? baseNotify?.channel,
      to: override.to ?? baseNotify?.to,
      accountId: override.accountId ?? baseNotify?.accountId,
    });
  }
  const baseAgent = base.kind === "agent" ? base : undefined;
  const message = typeof override.message === "string" ? override.message : (baseAgent?.message ?? "");
  const wakeMode = override.wakeMode === "next-sentry" ? "next-sentry" : (baseAgent?.wakeMode ?? "now");
  return validateAction({
    kind: "agent",
    message,
    wakeMode,
    name: override.name ?? baseAgent?.name,
    agentId: override.agentId ?? baseAgent?.agentId,
    // Keep projectId strictly static from server config; transforms and payloads cannot override it.
    projectId: baseAgent?.projectId,
    sessionKey: override.sessionKey ?? baseAgent?.sessionKey,
    deliver: typeof override.deliver === "boolean" ? override.deliver : baseAgent?.deliver,
    allowUnsafeExternalContent:
      typeof override.allowUnsafeExternalContent === "boolean"
        ? override.allowUnsafeExternalContent
        : baseAgent?.allowUnsafeExternalContent,
    channel: override.channel ?? baseAgent?.channel,
    to: override.to ?? baseAgent?.to,
    model: override.model ?? baseAgent?.model,
    thinking: override.thinking ?? baseAgent?.thinking,
    timeoutSeconds: override.timeoutSeconds ?? baseAgent?.timeoutSeconds,
  });
}

function validateAction(action: HookAction): HookMappingResult {
  if (action.kind === "wake") {
    if (!action.text?.trim()) {
      return { ok: false, error: "hook mapping requires text" };
    }
    return { ok: true, action };
  }
  if (action.kind === "notify") {
    if (!action.message?.trim()) {
      return { ok: false, error: "hook notify mapping requires a rendered message" };
    }
    // Require a concrete, deterministic destination: an inbound webhook has no
    // session context for "last" to resolve against, and a fixed channel/to also
    // keeps the dedup scope identical to the resolved delivery target.
    if (!action.channel || action.channel === "last") {
      return {
        ok: false,
        error: 'hook notify mapping requires an explicit channel (not "last")',
      };
    }
    if (!action.to?.trim()) {
      return { ok: false, error: "hook notify mapping requires a recipient (to)" };
    }
    return { ok: true, action };
  }
  if (!action.message?.trim()) {
    return { ok: false, error: "hook mapping requires message" };
  }
  return { ok: true, action };
}

async function loadTransform(transform: HookMappingTransformResolved): Promise<HookTransformFn> {
  const cacheKey = `${transform.modulePath}::${transform.exportName ?? "default"}`;
  const cached = transformCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const mod = await importFileModule({ modulePath: transform.modulePath });
  const fn = resolveTransformFn(mod, transform.exportName);
  transformCache.set(cacheKey, fn);
  return fn;
}

function resolveTransformFn(mod: Record<string, unknown>, exportName?: string): HookTransformFn {
  const candidate = resolveFunctionModuleExport<HookTransformFn>({
    mod,
    exportName,
    fallbackExportNames: ["default", "transform"],
  });
  if (!candidate) {
    throw new Error("hook transform module must export a function");
  }
  return candidate;
}

function resolvePath(baseDir: string, target: string): string {
  if (!target) {
    return path.resolve(baseDir);
  }
  return path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseDir, target);
}

function escapesBase(baseDir: string, candidate: string): boolean {
  // path-comparison-allow: the symlink-escape half, comparing two REALPATHS
  // this function resolved itself. The spelling question is answered above by
  // `isWithin`; this one answers "does the link point out of the tree", and
  // must stay strict.
  const relative = path.relative(baseDir, candidate);
  // path-comparison-allow: two REALPATHS this module resolved itself. The
  // spelling question is answered by `isWithin` above; this answers "does the
  // link point out of the tree" and must stay strict.
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function safeRealpathSync(candidate: string): string | null {
  try {
    const nativeRealpath = fs.realpathSync.native as ((path: string) => string) | undefined;
    return nativeRealpath ? nativeRealpath(candidate) : fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

function resolveExistingAncestor(candidate: string): string | null {
  let current = path.resolve(candidate);
  while (true) {
    if (fs.existsSync(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function resolveContainedPath(baseDir: string, target: string, label: string): string {
  const base = path.resolve(baseDir);
  const trimmed = target?.trim();
  if (!trimmed) {
    throw new Error(`${label} module path is required`);
  }
  const resolved = resolvePath(base, trimmed);
  // Spelling-aware, not raw: `base` is derived from the resolver
  // (`path.dirname(CONFIG_PATH)`, which since 2026-09-02 answers `~/.1p`)
  // while `target` is PERSISTED and may still carry `~/.1p` for the
  // very same directory. A raw `path.relative` reads that as an escape and
  // the runtime refuses to start -- deploy 93, mai, 2026-09-02. For a base
  // that is not under the config home (a tenant's `/data/state`, an explicit
  // override) `isWithinAnyHomeSpelling` reduces to the raw check, and a path
  // outside every spelling is still outside.
  if (!isWithin(base, resolved)) {
    throw new Error(`${label} module path must be within ${base}: ${target}`);
  }

  // Block symlink escapes for existing path segments while preserving current
  // behavior for not-yet-created files.
  const baseRealpath = safeRealpathSync(base);
  const existingAncestor = resolveExistingAncestor(resolved);
  const existingAncestorRealpath = existingAncestor ? safeRealpathSync(existingAncestor) : null;
  if (baseRealpath && existingAncestorRealpath && escapesBase(baseRealpath, existingAncestorRealpath)) {
    throw new Error(`${label} module path must be within ${base}: ${target}`);
  }
  return resolved;
}

function resolveOptionalContainedPath(baseDir: string, target: string | undefined, label: string): string {
  const trimmed = target?.trim();
  if (!trimmed) {
    return path.resolve(baseDir);
  }
  return resolveContainedPath(baseDir, trimmed, label);
}

function normalizeMatchPath(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
}

function renderOptional(value: string | undefined, ctx: HookMappingContext) {
  if (!value) {
    return undefined;
  }
  const rendered = renderTemplate(value, ctx).trim();
  return rendered ? rendered : undefined;
}

export function renderTemplate(template: string, ctx: HookMappingContext) {
  if (!template) {
    return "";
  }
  return template.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_, expr: string) => {
    const value = resolveTemplateExpr(expr.trim(), ctx);
    if (value === undefined || value === null) {
      return "";
    }
    if (typeof value === "string") {
      return value;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    return JSON.stringify(value);
  });
}

function resolveTemplateExpr(expr: string, ctx: HookMappingContext) {
  if (expr === "path") {
    return ctx.path;
  }
  if (expr === "now") {
    return new Date().toISOString();
  }
  if (expr.startsWith("headers.")) {
    return getByPath(ctx.headers, expr.slice("headers.".length));
  }
  if (expr.startsWith("query.")) {
    return getByPath(Object.fromEntries(ctx.url.searchParams.entries()), expr.slice("query.".length));
  }
  if (expr.startsWith("payload.")) {
    return getByPath(ctx.payload, expr.slice("payload.".length));
  }
  return getByPath(ctx.payload, expr);
}

// Block traversal into prototype-chain properties on attacker-controlled
// webhook payloads.  Mirrors the same blocklist used by config-paths.ts
// for config path traversal.
const BLOCKED_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function getByPath(input: Record<string, unknown>, pathExpr: string): unknown {
  if (!pathExpr) {
    return undefined;
  }
  const parts: Array<string | number> = [];
  const re = /([^.[\]]+)|(\[(\d+)\])/g;
  let match = re.exec(pathExpr);
  while (match) {
    if (match[1]) {
      parts.push(match[1]);
    } else if (match[3]) {
      parts.push(Number(match[3]));
    }
    match = re.exec(pathExpr);
  }
  let current: unknown = input;
  for (const part of parts) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (typeof part === "number") {
      if (!Array.isArray(current)) {
        return undefined;
      }
      current = current[part] as unknown;
      continue;
    }
    if (BLOCKED_PATH_KEYS.has(part)) {
      return undefined;
    }
    if (typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
