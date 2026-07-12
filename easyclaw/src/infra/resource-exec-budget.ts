import type { OpenClawConfig } from "../config/config.js";

const MIB = 1024 * 1024;

export const DEFAULT_EXEC_MEMORY_FRACTION = 0.25;
export const DEFAULT_EXEC_MEMORY_MIN_MIB = 512;
export const DEFAULT_EXEC_MEMORY_MAX_MIB = 1536;
export const DEFAULT_EXEC_NODE_HEAP_MIB = 1152;
export const DEFAULT_EXEC_MEMORY_SAMPLE_MS = 500;

export interface ResolvedExecMemoryConfig {
  enabled: boolean;
  memoryFraction: number;
  minMemoryMiB: number;
  maxMemoryMiB: number;
  nodeHeapMiB: number;
  sampleMilliseconds: number;
}

export interface ExecMemoryBudget {
  memoryLimitBytes: number;
  nodeHeapMiB: number;
  sampleMilliseconds: number;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function resolveExecMemoryConfig(cfg?: OpenClawConfig): ResolvedExecMemoryConfig {
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const raw = (resources.exec ?? {}) as Record<string, unknown>;
  return {
    enabled: raw.enabled !== false,
    memoryFraction: Math.min(
      0.8,
      Math.max(0.05, finiteNumber(raw.memoryFraction, DEFAULT_EXEC_MEMORY_FRACTION)),
    ),
    minMemoryMiB: Math.floor(
      Math.min(8192, Math.max(128, finiteNumber(raw.minMemoryMiB, DEFAULT_EXEC_MEMORY_MIN_MIB))),
    ),
    maxMemoryMiB: Math.floor(
      Math.min(8192, Math.max(128, finiteNumber(raw.maxMemoryMiB, DEFAULT_EXEC_MEMORY_MAX_MIB))),
    ),
    nodeHeapMiB: Math.floor(
      Math.min(8192, Math.max(128, finiteNumber(raw.nodeHeapMiB, DEFAULT_EXEC_NODE_HEAP_MIB))),
    ),
    sampleMilliseconds: Math.floor(
      Math.min(
        5000,
        Math.max(100, finiteNumber(raw.sampleMilliseconds, DEFAULT_EXEC_MEMORY_SAMPLE_MS)),
      ),
    ),
  };
}

export function resolveExecMemoryBudget(params: {
  cfg?: OpenClawConfig;
  containerLimitBytes: number | null | undefined;
}): ExecMemoryBudget | null {
  const resolved = resolveExecMemoryConfig(params.cfg);
  const containerLimitBytes = params.containerLimitBytes;
  if (
    !resolved.enabled ||
    typeof containerLimitBytes !== "number" ||
    !Number.isFinite(containerLimitBytes) ||
    containerLimitBytes <= 0
  ) {
    return null;
  }
  const minBytes = resolved.minMemoryMiB * MIB;
  const maxBytes = Math.max(minBytes, resolved.maxMemoryMiB * MIB);
  const memoryLimitBytes = Math.floor(
    Math.min(maxBytes, Math.max(minBytes, containerLimitBytes * resolved.memoryFraction)),
  );
  const budgetMiB = Math.max(1, Math.floor(memoryLimitBytes / MIB));
  return {
    memoryLimitBytes,
    // Leave non-heap headroom inside the aggregate tree budget. Multiple Node
    // children are still bounded by the process-tree fuse, not by multiplying
    // this per-process allowance.
    nodeHeapMiB: Math.max(128, Math.min(resolved.nodeHeapMiB, budgetMiB - 256)),
    sampleMilliseconds: resolved.sampleMilliseconds,
  };
}

const NODE_HEAP_FLAG = /(?:^|\s)--max-old-space-size(?:=|\s+)\d+(?=\s|$)/g;

export function applyExecNodeHeap(env: Record<string, string>, nodeHeapMiB: number): void {
  const existing = env.NODE_OPTIONS ?? env.Node_Options ?? env.node_options ?? "";
  const preserved = existing.replace(NODE_HEAP_FLAG, " ").replace(/\s+/g, " ").trim();
  env.NODE_OPTIONS = [preserved, `--max-old-space-size=${Math.floor(nodeHeapMiB)}`]
    .filter(Boolean)
    .join(" ");
  delete env.Node_Options;
  delete env.node_options;
}
