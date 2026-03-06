import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Plus, Shield, Trash2, Key, Globe, Zap, Check, X } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ProviderInfo = {
  id: string;
  provider: string;
  source: "profile" | "env";
  type?: string;
  preview?: string;
};

type TestResult = {
  status: "idle" | "testing" | "ok" | "fail";
  model?: string;
  reply?: string;
  latencyMs?: number;
  error?: string;
};

type ModelEntry = {
  id: string;
  provider: string;
  name?: string;
};

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const PROVIDER_DISPLAY: Record<string, { name: string; color: string }> = {
  anthropic: { name: "Claude Code", color: "bg-amber-500/10 text-amber-600" },
  "openai-codex": { name: "ChatGPT Subscription", color: "bg-emerald-500/10 text-emerald-600" },
  openai: { name: "OpenAI API", color: "bg-emerald-500/10 text-emerald-600" },
  openrouter: { name: "OpenRouter", color: "bg-violet-500/10 text-violet-600" },
  gemini: { name: "Google Gemini", color: "bg-blue-500/10 text-blue-600" },
  google: { name: "Google", color: "bg-blue-500/10 text-blue-600" },
  "google-vertex": { name: "Google Vertex", color: "bg-blue-500/10 text-blue-600" },
  mistral: { name: "Mistral", color: "bg-orange-500/10 text-orange-600" },
  cohere: { name: "Cohere", color: "bg-pink-500/10 text-pink-600" },
  together: { name: "Together", color: "bg-cyan-500/10 text-cyan-600" },
  deepseek: { name: "DeepSeek", color: "bg-indigo-500/10 text-indigo-600" },
  groq: { name: "Groq", color: "bg-red-500/10 text-red-600" },
};

/** Fallback aliases: tried only when exact provider match finds zero models. */
const PROVIDER_FALLBACKS: Record<string, string[]> = {
  google: ["gemini", "google-vertex"],
  gemini: ["google", "google-vertex"],
  "google-vertex": ["google", "gemini"],
};

function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.name ?? provider;
}

function providerColor(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.color ?? "bg-muted text-muted-foreground";
}

function credTypeBadge(info: ProviderInfo): string {
  if (info.source === "env") return "Env var";
  if (info.type === "oauth") return "OAuth";
  if (info.type === "token") return "Token";
  if (info.type === "api_key") return "API key";
  return "Profile";
}

/** Pick the cheapest/smallest model from a set. */
function pickSmallest(matching: ModelEntry[]): ModelEntry | undefined {
  const preferSmall = ["haiku", "mini", "flash", "nano", "lite", "small"];
  for (const hint of preferSmall) {
    const match = matching.find((m) => m.id.toLowerCase().includes(hint));
    if (match) return match;
  }
  return matching[0];
}

/** Find a model from the given provider, preferring smaller/cheaper ones. */
function pickTestModel(models: ModelEntry[], provider: string): ModelEntry | undefined {
  // Strict match first -- the gateway requires exact provider match for auth.
  const exact = models.filter((m) => m.provider.toLowerCase() === provider.toLowerCase());
  if (exact.length > 0) return pickSmallest(exact);

  // Fallback to related providers only for Google variants.
  const fallbacks = PROVIDER_FALLBACKS[provider];
  if (fallbacks) {
    for (const fb of fallbacks) {
      const fbMatch = models.filter((m) => m.provider.toLowerCase() === fb.toLowerCase());
      if (fbMatch.length > 0) return pickSmallest(fbMatch);
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ProvidersSection() {
  const gw = useGateway();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [showAddFlow, setShowAddFlow] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const modelsRef = useRef<ModelEntry[] | null>(null);

  const loadProviders = useCallback(async () => {
    setLoading(true);
    try {
      const res = await gw.request("onboard.status", {});
      if (res.ok) {
        const payload = res.payload as { providers?: ProviderInfo[] };
        setProviders(payload.providers ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [gw]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleRemoveClick = useCallback((profileId: string) => {
    if (confirmRemove === profileId) {
      // Second click -- actually remove.
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmRemove(null);
      void (async () => {
        setRemoving(profileId);
        try {
          const res = await gw.request("onboard.auth.remove", { profileId });
          if (res.ok) {
            setProviders(prev => prev.filter(p => p.id !== profileId));
            setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
          }
        } finally {
          setRemoving(null);
        }
      })();
    } else {
      // First click -- enter confirm state with 3s timeout.
      setConfirmRemove(profileId);
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = setTimeout(() => setConfirmRemove(null), 3000);
    }
  }, [gw, confirmRemove]);

  const handleTest = useCallback(async (p: ProviderInfo) => {
    const startMs = Date.now();
    setTestResults(prev => ({ ...prev, [p.id]: { status: "testing" } }));

    try {
      // 1. Fetch available models (cached after first call).
      if (!modelsRef.current) {
        const modelsRes = await gw.request("models.list", {});
        if (!modelsRes.ok) throw new Error("Failed to fetch models");
        const payload = modelsRes.payload as { models?: ModelEntry[] };
        modelsRef.current = payload.models ?? [];
      }

      // 2. Pick a model from this provider.
      const model = pickTestModel(modelsRef.current, p.provider);
      if (!model) {
        setTestResults(prev => ({
          ...prev,
          [p.id]: { status: "fail", error: `No models found for ${providerDisplayName(p.provider)}` },
        }));
        return;
      }

      // 3. Send test message via the passthrough agent.
      //    Session key encodes the provider/model override for the hook.
      const sessionKey = `agent:passthrough:test:${model.provider}/${model.id}`;
      const idempotencyKey = crypto.randomUUID();

      const agentRes = await gw.request("agent", {
        message: "Reply with only the word OK.",
        agentId: "passthrough",
        sessionKey,
        idempotencyKey,
      });
      if (!agentRes.ok) {
        throw new Error(agentRes.error?.message ?? "Agent request failed");
      }
      const { runId } = agentRes.payload as { runId?: string };
      if (!runId) throw new Error("No runId returned");

      // 4. Wait for the agent run to complete (60s timeout).
      const waitRes = await gw.request("agent.wait", { runId, timeoutMs: 60_000 });
      if (!waitRes.ok) throw new Error(waitRes.error?.message ?? "Wait failed");
      const waitPayload = waitRes.payload as { status?: string; error?: string };
      if (waitPayload.status === "timeout") throw new Error("Test timed out");
      if (waitPayload.status === "error") throw new Error(waitPayload.error ?? "Agent error");

      // 5. Fetch the chat history to extract the reply.
      const histRes = await gw.request("chat.history", { sessionKey, limit: 10 });
      let reply = "";
      if (histRes.ok) {
        const histPayload = histRes.payload as { messages?: Array<{ role?: string; content?: unknown }> };
        const msgs = histPayload.messages ?? [];
        const assistant = msgs.filter((m) => m.role === "assistant").pop();
        if (assistant) {
          if (typeof assistant.content === "string") {
            reply = assistant.content.trim();
          } else if (Array.isArray(assistant.content)) {
            reply = (assistant.content as Array<{ type?: string; text?: string }>)
              .filter((b) => b.type === "text")
              .map((b) => b.text?.trim() ?? "")
              .join(" ");
          }
        }
      }

      const latencyMs = Date.now() - startMs;
      setTestResults(prev => ({
        ...prev,
        [p.id]: { status: "ok", model: model.id, reply: reply || "(empty)", latencyMs },
      }));
    } catch (err) {
      setTestResults(prev => ({
        ...prev,
        [p.id]: { status: "fail", error: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, [gw]);

  const handleAddSuccess = useCallback(() => {
    setShowAddFlow(false);
    // Invalidate models cache so next test picks up new provider models.
    modelsRef.current = null;
    setTimeout(() => void loadProviders(), 2000);
  }, [loadProviders]);

  return (
    <div className="bg-card border border-border rounded-xl p-6 space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">Model Providers</h2>
          <p className="text-xs text-muted-foreground">
            LLM credentials that power your agents. Add multiple providers for redundancy.
          </p>
        </div>
        {!showAddFlow && (
          <button
            onClick={() => setShowAddFlow(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            Add provider
          </button>
        )}
      </div>

      {/* Current providers list */}
      {loading ? (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading providers...
        </div>
      ) : providers.length === 0 && !showAddFlow ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
          <Shield className="w-8 h-8 text-muted-foreground mx-auto mb-2" />
          <p className="text-sm text-muted-foreground">No providers configured.</p>
          <button
            onClick={() => setShowAddFlow(true)}
            className="mt-2 text-sm text-primary hover:underline"
          >
            Add your first provider
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {providers.map((p) => {
            const initials = providerDisplayName(p.provider).slice(0, 2).toUpperCase();
            const test = testResults[p.id] ?? { status: "idle" as const };
            return (
              <div key={p.id} className="rounded-lg border border-border">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-lg ${providerColor(p.provider)} flex items-center justify-center shrink-0 text-xs font-bold`}
                    >
                      {p.source === "env" ? (
                        <Globe className="w-4 h-4" />
                      ) : p.type === "oauth" ? (
                        <Shield className="w-4 h-4" />
                      ) : (
                        initials
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground">
                        {providerDisplayName(p.provider)}
                      </div>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Key className="w-3 h-3" />
                          {credTypeBadge(p)}
                        </span>
                        {p.preview && (
                          <span className="font-mono">{p.preview}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {/* Test button */}
                    <button
                      onClick={() => void handleTest(p)}
                      disabled={test.status === "testing"}
                      className="p-2 rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors disabled:opacity-50"
                      title="Test credential"
                    >
                      {test.status === "testing" ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : test.status === "ok" ? (
                        <Check className="w-4 h-4 text-green-500" />
                      ) : test.status === "fail" ? (
                        <X className="w-4 h-4 text-destructive" />
                      ) : (
                        <Zap className="w-4 h-4" />
                      )}
                    </button>

                    {/* Remove button (two-step: click → confirm → remove) */}
                    <button
                      onClick={() => handleRemoveClick(p.id)}
                      disabled={removing === p.id}
                      className={`p-2 rounded-lg transition-colors disabled:opacity-50 ${
                        confirmRemove === p.id
                          ? "bg-destructive/10 text-destructive"
                          : "text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      }`}
                      title={confirmRemove === p.id ? "Click again to confirm" : "Remove provider"}
                    >
                      {removing === p.id ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : confirmRemove === p.id ? (
                        <span className="text-xs font-medium px-0.5">Remove?</span>
                      ) : (
                        <Trash2 className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Test result row */}
                {test.status === "ok" && (
                  <div className="border-t border-border px-4 py-2 flex items-center gap-2 text-xs">
                    <Check className="w-3.5 h-3.5 text-green-500 shrink-0" />
                    <span className="text-green-600 font-medium">OK</span>
                    <span className="text-muted-foreground">
                      {test.model} replied &ldquo;{test.reply}&rdquo; in {test.latencyMs}ms
                    </span>
                  </div>
                )}
                {test.status === "fail" && (
                  <div className="border-t border-border px-4 py-2 flex items-center gap-2 text-xs">
                    <X className="w-3.5 h-3.5 text-destructive shrink-0" />
                    <span className="text-destructive truncate">{test.error}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Inline add-provider flow */}
      {showAddFlow && (
        <div className="border-t border-border pt-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-medium text-foreground">Add a provider</h3>
            <button
              onClick={() => setShowAddFlow(false)}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              Cancel
            </button>
          </div>
          <ProviderSetupScreen
            recheck={loadProviders}
            embedded
            onSuccess={handleAddSuccess}
          />
        </div>
      )}
    </div>
  );
}
