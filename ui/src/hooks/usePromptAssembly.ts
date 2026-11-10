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
    /** Tools declared but loaded only when the agent needs one: not in a call's size. */
    deferredTools: AssembledToolsSize;
    /** What one call carries: the system prompt plus the eager tools. */
    callBytes: number;
    callTokens: number;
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
        const payload = res.payload as (PromptAssembly & { error?: string; message?: string }) | undefined;
        if (res.ok && payload && typeof payload.systemPrompt === "string") {
          setAssembly({
            ...payload,
            tools: Array.isArray(payload.tools) ? payload.tools : [],
            deferredToolNames: Array.isArray(payload.deferredToolNames) ? payload.deferredToolNames : [],
          });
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
