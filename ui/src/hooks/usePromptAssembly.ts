import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";

/**
 * The agent's real prompt, built on demand by `prompt-config.assemble`.
 *
 * The runtime runs a dry run of a first turn in a fresh web chat with the
 * agent: the real run pipeline assembles the request (system prompt, tools,
 * deferred tools) on the model that chat would start on, and stops before the
 * provider call. Nothing is sent and nothing is kept, so this is not a capture
 * of some earlier turn: it is what the agent would be given now. A dry run
 * takes a moment, so it runs when the tab opens and when `rebuild` is called,
 * never in the background.
 */

export interface AssembledTool {
  name: string;
  description: string;
  /** The tool's JSON schema as the request carries it. */
  parameters: unknown;
}

/** A group of the request's tools and their size as the request serializes them. */
export interface AssembledToolsSize {
  count: number;
  bytes: number;
  tokens: number;
}

export interface PromptAssembly {
  agentId: string;
  surface: string;
  assembledAt: number;
  provider: string;
  model: string;
  systemPrompt: string;
  /** Every tool on the request, deferred ones included. */
  tools: AssembledTool[];
  deferredToolNames: string[];
  /** The runtime's sizes (`runtime/src/agents/prompt-config/assemble.ts`). */
  counts: {
    systemBytes: number;
    systemTokens: number;
    /** Tools sent in full: in the model's context on every call. */
    eagerTools: AssembledToolsSize;
    /** Tools sent with every request but loaded into context only when the agent needs one. */
    deferredTools: AssembledToolsSize;
    /** What the model holds in context on every call: the system prompt plus the eager tools. */
    callBytes: number;
    callTokens: number;
  };
}

function isToolsSize(value: unknown): value is AssembledToolsSize {
  const size = value as Partial<AssembledToolsSize> | null | undefined;
  return typeof size?.count === "number" && typeof size.bytes === "number" && typeof size.tokens === "number";
}

/**
 * The reply is checked here, once, so the tab never renders a report it cannot
 * read: a gateway older than the UI (a UI-only roll) answers without the tool
 * split, and rendering that would throw past the tab to the app's error screen.
 */
function readAssembly(payload: unknown): PromptAssembly | null {
  const report = payload as Partial<PromptAssembly> | null | undefined;
  const counts = report?.counts;
  if (
    typeof report?.systemPrompt !== "string" ||
    typeof counts?.systemBytes !== "number" ||
    typeof counts.systemTokens !== "number" ||
    typeof counts.callBytes !== "number" ||
    typeof counts.callTokens !== "number" ||
    !isToolsSize(counts.eagerTools) ||
    !isToolsSize(counts.deferredTools)
  ) {
    return null;
  }
  return {
    ...(report as PromptAssembly),
    tools: Array.isArray(report.tools) ? report.tools : [],
    deferredToolNames: Array.isArray(report.deferredToolNames) ? report.deferredToolNames : [],
  };
}

export function usePromptAssembly(agentId: string | undefined): {
  assembly: PromptAssembly | null;
  loading: boolean;
  error: string | null;
  rebuild: () => void;
} {
  const gw = useContext(GatewayContext);
  const connected = gw.status === "connected";
  const [assembly, setAssembly] = useState<PromptAssembly | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  // A different agent's prompt must not show for a frame under the new one.
  const [seededAgentId, setSeededAgentId] = useState(agentId);
  if (seededAgentId !== agentId) {
    setSeededAgentId(agentId);
    setAssembly(null);
    setError(null);
  }

  const rebuild = useCallback(() => {
    if (!agentId || !connected) return;
    const id = ++requestRef.current;
    setLoading(true);
    setError(null);
    gw.request("prompt-config.assemble", { agentId, surface: "webchat" }).then(
      (res) => {
        if (id !== requestRef.current) return;
        const payload = res.payload as { error?: string; message?: string } | undefined;
        const report = res.ok ? readAssembly(res.payload) : null;
        if (report) {
          setAssembly(report);
        } else if (res.ok) {
          setError("the gateway's report has no per-call counts; it may be older than this page");
        } else {
          setError(payload?.message ?? payload?.error ?? "The prompt could not be assembled.");
        }
        setLoading(false);
      },
      (err: unknown) => {
        if (id !== requestRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
  }, [gw, agentId, connected]);

  useEffect(() => {
    rebuild();
  }, [rebuild]);

  return { assembly, loading, error, rebuild };
}
