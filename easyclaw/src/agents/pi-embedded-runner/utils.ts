import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ReasoningLevel, ThinkLevel } from "../../auto-reply/thinking.js";

export function mapThinkingLevel(level?: ThinkLevel): ThinkingLevel {
  // pi-agent-core supports "xhigh"; OpenClaw enables it for specific models.
  if (!level) {
    return "off";
  }
  // "adaptive" maps to "medium" at the pi-agent-core layer.  The Pi SDK
  // provider then translates this to `thinking.type: "adaptive"` with
  // `output_config.effort: "medium"` for models that support it (Opus 4.6,
  // Sonnet 4.6).
  if (level === "adaptive") {
    return "medium";
  }
  // pi-agent-core has no "max" tier; xhigh is its ceiling. Provider stream
  // wrappers translate to the native max where one exists (Anthropic
  // output_config.effort, Ollama think:"max", Z.AI reasoning_effort).
  if (level === "max") {
    return "xhigh";
  }
  // "ultra" (GPT-5.6 sol/terra) is also above pi-agent-core's ceiling; the
  // codex effort wrapper re-applies the native level on the outgoing payload.
  if (level === "ultra") {
    return "xhigh";
  }
  return level;
}

export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    const serialized = JSON.stringify(error);
    return serialized ?? "Unknown error";
  } catch {
    return "Unknown error";
  }
}

export type { ReasoningLevel, ThinkLevel };
