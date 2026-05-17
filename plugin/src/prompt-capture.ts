import * as fs from "fs/promises";
import * as nodePath from "path";

import { resolveAgentWorkspaceDir } from "./role-resolvers.js";

/** Per-agent on-disk capture of the last LLM-input event. */
export const CAPTURE_FILENAME = ".prompt-capture.json";

export interface CapturedTool {
  name: string;
  description: string;
  schema: unknown;
}

export interface CapturedLlmInput {
  systemPrompt: string;
  userPrompt: string;
  historyCount: number;
  provider: string;
  model: string;
  imagesCount: number;
  tools: CapturedTool[];
  capturedAt: number;
  /** Actual input token count from the provider's response, filled in by
   *  the `llm_output` hook once usage data is available. Null until the
   *  first response lands; stale captures (still running) will still be
   *  null even though capturedAt is set. Prefer this over UI char-based
   *  estimates when present. */
  inputTokens?: number | null;
  /** Actual output token count from the provider's response. Same
   *  nullability semantics as inputTokens. */
  outputTokens?: number | null;
}

/**
 * Reduce a raw Pi SDK tool definition to the three fields the UI needs.
 * Pi tools are class instances with closures and runtime state attached; we
 * only want the name, human description, and JSON parameter schema so the
 * capture file stays small and serialisable.
 */
export function summariseTool(raw: any): CapturedTool | null {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!name) return null;
  const description = typeof raw.description === "string" ? raw.description : "";
  const schema =
    raw.parameters ??
    raw.inputSchema ??
    raw.input_schema ??
    raw.schema ??
    null;
  return { name, description, schema };
}

export function summariseTools(raw: unknown): CapturedTool[] {
  if (!Array.isArray(raw)) return [];
  const out: CapturedTool[] = [];
  for (const t of raw) {
    const s = summariseTool(t);
    if (s) out.push(s);
  }
  return out;
}

/**
 * The cache is on globalThis because OpenClaw evaluates the plugin function
 * separately for hooks (agent runner) and gateway methods (server context),
 * creating separate closures. Without a shared reference the llm_input hook
 * would write to one Map while the RPC handler reads from another.
 */
export function getLlmInputCache(): Map<string, CapturedLlmInput> {
  const g = globalThis as any;
  if (!g.__llmInputCache) g.__llmInputCache = new Map<string, CapturedLlmInput>();
  return g.__llmInputCache as Map<string, CapturedLlmInput>;
}

/** Read persisted capture from disk into the in-memory cache. */
export async function loadCaptureFromDisk(agentId: string): Promise<CapturedLlmInput | null> {
  try {
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const raw = await fs.readFile(nodePath.join(workspaceDir, CAPTURE_FILENAME), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.systemPrompt === "string" && typeof parsed.capturedAt === "number") {
      // Normalise legacy captures that only had systemPrompt
      const full: CapturedLlmInput = {
        systemPrompt: parsed.systemPrompt,
        userPrompt: parsed.userPrompt ?? "",
        historyCount: parsed.historyCount ?? 0,
        provider: parsed.provider ?? "",
        model: parsed.model ?? "",
        imagesCount: parsed.imagesCount ?? 0,
        tools: Array.isArray(parsed.tools) ? parsed.tools : [],
        capturedAt: parsed.capturedAt,
        inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
        outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
      };
      getLlmInputCache().set(agentId, full);
      return full;
    }
  } catch { /* missing or invalid */ }
  return null;
}

/** Persist capture to disk (fire-and-forget, errors logged). */
export function saveCapturedToDisk(
  agentId: string,
  data: CapturedLlmInput,
  logger: { warn: (msg: string) => void },
): void {
  resolveAgentWorkspaceDir(agentId).then((workspaceDir) => {
    fs.writeFile(
      nodePath.join(workspaceDir, CAPTURE_FILENAME),
      JSON.stringify(data) + "\n",
      "utf-8",
    ).catch((err: unknown) => {
      logger.warn(`[prompt-capture] failed to persist for ${agentId}: ${err}`);
    });
  }).catch(() => {});
}
