// providers.retarget (router plan B-7): the 1p.json pass. Pure: it takes the
// config as parsed, and returns the moved config and what it moved, so the
// dry run and the write (through the config transaction) share one walk.
//
// - Every model value naming `from` (`from/model`, with a level or an account)
//   moves, wherever it sits: the default model and its fallbacks, each agent's model,
//   modelPicks, channel and heartbeat models, cron-like slots, fallbacks. A
//   list that would name one model twice keeps the earlier entry.
// - The per-model maps (`agents.defaults.models`, an agent's `models`) move
//   their keys; settings the target's key already has win a clash.
// - `tools.byProvider[from]` moves to the target's key unless it has one.
// - A `provider` field naming `from` (a media model's `{ provider, model }`,
//   `talk.provider`, `tools.web.search.provider`) moves.
// - The connection's own definition (`models.providers[from]`) and its
//   accounts (`auth.profiles`, `auth.order`) are kept: removing them is the
//   separate Remove step, after the move.

import {
  namesProfile,
  namesProviderRef,
  retargetChain,
  retargetChainEntry,
  sameProvider,
  type RetargetIds,
} from "./refs.js";
import type { RetargetKept, RetargetReference } from "./types.js";

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const SKIPPED_PATHS = new Set(["models.providers", "auth"]);

export type ConfigRetarget = { next: PlainRecord; references: RetargetReference[]; kept: RetargetKept[] };

export function retargetConfig(ids: RetargetIds, config: PlainRecord): ConfigRetarget {
  const next = structuredClone(config);
  const references: RetargetReference[] = [];
  walk(ids, next, "", references);
  return { next, references, kept: keptInConfig(ids, config) };
}

function where(path: string): string {
  return `1p.json ${path}`;
}

function walk(ids: RetargetIds, node: PlainRecord | unknown[], path: string, refs: RetargetReference[]): void {
  if (Array.isArray(node)) {
    const strings = node.every((v) => typeof v === "string");
    if (strings && node.length > 0) {
      const moved = retargetChain(ids, node);
      if (moved) {
        refs.push({
          kind: "config-model",
          where: where(path),
          before: JSON.stringify(node),
          after: JSON.stringify(moved),
        });
        node.splice(0, node.length, ...moved);
      }
      return;
    }
    node.forEach((v, i) => {
      if (isRecord(v) || Array.isArray(v)) {
        walk(ids, v, `${path}[${i}]`, refs);
      }
    });
    return;
  }
  for (const key of Object.keys(node)) {
    const childPath = path ? `${path}.${key}` : key;
    if (SKIPPED_PATHS.has(childPath)) {
      continue;
    }
    const value = node[key];
    if (typeof value === "string") {
      // A `provider` field names the connection alone: a media model's `{ provider, model }`, talk, web search.
      if (key === "provider" && sameProvider(value, ids.from)) {
        refs.push({ kind: "config-provider", where: where(childPath), before: value, after: ids.to });
        node[key] = ids.to;
        continue;
      }
      const moved = retargetChainEntry(ids, value);
      if (moved !== undefined) {
        refs.push({ kind: "config-model", where: where(childPath), before: value, after: moved });
        node[key] = moved;
      }
      continue;
    }
    if (key === "models" && isRecord(value)) {
      moveModelMapKeys(ids, value, childPath, refs);
    }
    if (key === "byProvider" && path.endsWith("tools") && isRecord(value)) {
      moveToolPolicyKey(ids, value, childPath, refs);
    }
    if (isRecord(value) || Array.isArray(value)) {
      walk(ids, value, childPath, refs);
    }
  }
}

function moveModelMapKeys(ids: RetargetIds, map: PlainRecord, path: string, refs: RetargetReference[]): void {
  for (const key of Object.keys(map)) {
    if (!namesProviderRef(ids, key)) {
      continue;
    }
    const nextKey = retargetChainEntry(ids, key);
    if (nextKey === undefined) {
      continue;
    }
    const value = map[key];
    const existing = map[nextKey];
    delete map[key];
    map[nextKey] = isRecord(existing) && isRecord(value) ? { ...value, ...existing } : (existing ?? value);
    refs.push({ kind: "config-model-key", where: where(`${path}[${key}]`), before: key, after: nextKey });
  }
}

function moveToolPolicyKey(ids: RetargetIds, map: PlainRecord, path: string, refs: RetargetReference[]): void {
  for (const key of Object.keys(map)) {
    if (!sameProvider(key, ids.from)) {
      continue;
    }
    const value = map[key];
    delete map[key];
    if (!(ids.to in map)) {
      map[ids.to] = value;
    }
    refs.push({ kind: "config-tool-policy", where: where(`${path}[${key}]`), before: key, after: ids.to });
  }
}

function keptInConfig(ids: RetargetIds, config: PlainRecord): RetargetKept[] {
  const kept: RetargetKept[] = [];
  const providers = isRecord(config.models) ? config.models.providers : undefined;
  if (isRecord(providers)) {
    for (const key of Object.keys(providers)) {
      if (sameProvider(key, ids.from)) {
        kept.push({ where: `1p.json models.providers[${key}]`, why: "the connection itself: Remove takes it out" });
      }
    }
  }
  const auth = isRecord(config.auth) ? config.auth : undefined;
  if (auth && isRecord(auth.profiles)) {
    for (const key of Object.keys(auth.profiles)) {
      if (namesProfile(ids, key)) {
        kept.push({ where: `1p.json auth.profiles[${key}]`, why: "the account itself: Remove takes it out" });
      }
    }
  }
  if (auth && isRecord(auth.order)) {
    for (const key of Object.keys(auth.order)) {
      if (sameProvider(key, ids.from)) {
        kept.push({ where: `1p.json auth.order[${key}]`, why: "its own accounts' order: Remove takes it out" });
      }
    }
  }
  return kept;
}
