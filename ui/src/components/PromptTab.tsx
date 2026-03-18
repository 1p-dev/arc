import { useState, useMemo, useEffect, useContext, useCallback, useRef } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Sparkles,
  Wrench,
  Loader2,
  ToggleLeft,
  ToggleRight,
  RefreshCw,
  Plus,
  Trash2,
  RotateCcw,
  Copy,
  Save,
  Zap,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AgentProfile, ToolsConfig } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import {
  type PromptConfig,
  usePromptConfig,
  savePromptConfig,
  copyPromptConfig,
  getPromptConfigDefaults,
} from "@/monitors/hooks";

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}

function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

function formatTimeAgo(ts: number): string {
  const secs = Math.round((Date.now() - ts) / 1000);
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  return `${Math.round(secs / 3600)}h ago`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface InspectSection {
  name: string;
  kind: "bootstrap" | "custom" | "plugin" | "plugin-text";
  chars: number;
  tokens: number;
  enabled: boolean;
  content: string | null;
}

interface CapturedLlmInput {
  content: string;       // systemPrompt
  userPrompt: string;
  historyCount: number;
  provider: string;
  model: string;
  imagesCount: number;
  capturedAt: number;
}

interface SkillContent {
  name: string;
  content: string;
  charCount: number;
}

// ---------------------------------------------------------------------------
// Hook: fetch inspect data from gateway
// ---------------------------------------------------------------------------

function usePromptInspect(agentId: string | undefined): {
  sections: InspectSection[];
  basePromptMode: string;
  capturedInput: CapturedLlmInput | null;
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sections, setSections] = useState<InspectSection[]>([]);
  const [basePromptMode, setBasePromptMode] = useState("full");
  const [capturedInput, setCapturedInput] = useState<CapturedLlmInput | null>(null);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (!agentId || gw.status !== "connected") {
      setSections([]);
      setLoading(false);
      return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    gw.request("prompt-config.inspect", { agentId }).then(
      (res: any) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          setSections(res.payload.sections ?? []);
          setBasePromptMode(res.payload.basePromptMode ?? "full");
          const bsp = res.payload.baseSystemPrompt;
          setCapturedInput(bsp ? {
            content: bsp.content,
            userPrompt: bsp.userPrompt ?? "",
            historyCount: bsp.historyCount ?? 0,
            provider: bsp.provider ?? "",
            model: bsp.model ?? "",
            imagesCount: bsp.imagesCount ?? 0,
            capturedAt: bsp.capturedAt,
          } : null);
        }
        setLoading(false);
      },
      () => {
        if (id !== fetchRef.current) return;
        setLoading(false);
      },
    );
  }, [gw, agentId]);

  useEffect(() => { doFetch(); }, [doFetch]);

  return { sections, basePromptMode, capturedInput, loading, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Hook: fetch skill content
// ---------------------------------------------------------------------------

function useSkillsContent(names: string[]): { data: Map<string, SkillContent>; loading: boolean } {
  const gw = useContext(GatewayContext);
  const [data, setData] = useState<Map<string, SkillContent>>(new Map());
  const [loading, setLoading] = useState(false);
  const namesKey = names.join(",");

  useEffect(() => {
    if (names.length === 0 || gw.status !== "connected") {
      setData(new Map());
      return;
    }
    setLoading(true);
    gw.request("skills.content", { names }).then(
      (res: any) => {
        if (res.ok && res.payload?.skills) {
          const map = new Map<string, SkillContent>();
          for (const s of res.payload.skills as SkillContent[]) {
            map.set(s.name, s);
          }
          setData(map);
        }
        setLoading(false);
      },
      () => { setLoading(false); },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gw, namesKey]);

  return { data, loading };
}

// ---------------------------------------------------------------------------
// Tool profile estimates
// ---------------------------------------------------------------------------

const PROFILE_BUILTIN_TOOLS: Record<string, string[]> = {
  full:      [],
  coding:    ["read", "write", "edit", "apply_patch", "exec", "process", "memory_search", "memory_get", "sessions_list", "sessions_history", "sessions_send", "sessions_spawn", "subagents", "session_status", "cron", "image"],
  messaging: ["sessions_list", "sessions_history", "sessions_send", "session_status", "message"],
  minimal:   ["session_status"],
};

const PLUGIN_TOOL_CATEGORIES: Record<string, string[]> = {
  "Orchestration":  ["job_create", "job_list", "job_status", "job_workspace_repair", "job_run", "run_create", "run_start", "run_complete", "task_approve_plan", "task_reject_plan"],
  "Task work":      ["task_add", "task_claim", "task_complete", "task_fail", "task_submit_plan", "task_log", "task_attach", "task_link_session", "task_retry", "session_digest"],
  "Communication":  ["teammate_message", "teammate_broadcast", "teammate_inbox"],
  "Workspace":      ["workspace_list_files", "workspace_read_file", "workspace_write_file", "workspace_search", "workspace_show"],
  "Workspace mgmt": ["workspace_create", "workspace_delete", "workspace_get", "workspace_list", "workspace_update"],
  "Search":         ["fold_search", "fold_memories", "search_query"],
  "Management":     ["fold_status", "fold_stats", "fold_attach", "fold_detach", "fold_reindex", "search_index_status", "search_reindex"],
  "Provisioning":   ["agent_create", "avatar_set", "site_admin"],
  "Debug":          ["debug_session_list", "debug_session_read", "debug_job_trace"],
};

const TOKENS_PER_TOOL = 400;

function estimateToolTokens(
  agentToolsConfig: ToolsConfig | null | undefined,
  globalToolsConfig: ToolsConfig | undefined,
) {
  const denyAll = agentToolsConfig?.deny?.includes("*");
  if (denyAll) {
    return { profile: "none", builtinTools: [] as string[], pluginTools: [] as string[], toolCount: 0, tokenEstimate: 0, categories: [] as { name: string; tools: string[] }[] };
  }

  const profile = agentToolsConfig?.profile ?? globalToolsConfig?.profile ?? "full";
  const builtinTools = PROFILE_BUILTIN_TOOLS[profile] ?? [];
  const builtinExtras = ["web_search", "web_fetch", "browser", "message", "agents_list"];
  const alsoAllow = agentToolsConfig?.alsoAllow ?? [];
  const pluginTools = alsoAllow.filter(t => !builtinExtras.includes(t));
  const extraBuiltins = alsoAllow.filter(t => builtinExtras.includes(t));
  const allBuiltins = profile === "full" ? [] : [...builtinTools, ...extraBuiltins];
  const toolCount = profile === "full" ? 60 + pluginTools.length : allBuiltins.length + pluginTools.length;

  const pluginSet = new Set(pluginTools);
  const categories: { name: string; tools: string[] }[] = [];
  const categorised = new Set<string>();
  for (const [cat, tools] of Object.entries(PLUGIN_TOOL_CATEGORIES)) {
    const matched = tools.filter(t => pluginSet.has(t));
    if (matched.length > 0) {
      categories.push({ name: cat, tools: matched });
      matched.forEach(t => categorised.add(t));
    }
  }
  const uncategorised = pluginTools.filter(t => !categorised.has(t));
  if (uncategorised.length > 0) {
    categories.push({ name: "Other", tools: uncategorised });
  }

  return { profile, builtinTools: allBuiltins, pluginTools, toolCount, tokenEstimate: toolCount * TOKENS_PER_TOOL, categories };
}

// ---------------------------------------------------------------------------
// Collapsible file section with toggle switch
// ---------------------------------------------------------------------------

function ToggleableFileSection({
  section,
  toggleEnabled,
  onRemove,
}: {
  section: InspectSection;
  toggleEnabled?: (name: string, enabled: boolean) => void;
  onRemove?: () => void;
}) {
  const [open, setOpen] = useState(false);

  const kindLabel =
    section.kind === "bootstrap" ? "bootstrap" :
    section.kind === "custom" ? "custom file" :
    section.kind === "plugin-text" ? "plugin text" :
    "plugin flag";

  const kindColor =
    section.kind === "bootstrap" ? "bg-blue-500/10 text-blue-600 dark:text-blue-400" :
    section.kind === "custom" ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" :
    "bg-amber-500/10 text-amber-600 dark:text-amber-400";

  return (
    <div className={`border border-border rounded-xl overflow-hidden ${!section.enabled ? "opacity-50" : ""}`}>
      <div className="flex items-center">
        {/* Toggle switch -- full-height click target */}
        {toggleEnabled && (section.kind === "bootstrap" || section.kind === "custom") && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              toggleEnabled(section.name, !section.enabled);
            }}
            className="pl-4 pr-2 py-3 shrink-0 self-stretch flex items-center"
            title={section.enabled ? "Disable" : "Enable"}
          >
            {section.enabled ? (
              <ToggleRight className="w-7 h-7 text-primary" />
            ) : (
              <ToggleLeft className="w-7 h-7 text-muted-foreground" />
            )}
          </button>
        )}
        {/* Expand/collapse */}
        <button
          onClick={() => setOpen(!open)}
          className={`flex-1 flex items-center gap-3 ${toggleEnabled ? "pl-1" : "pl-4"} pr-4 py-3 text-left hover:bg-accent/50 transition-colors`}
        >
          {open ? (
            <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
          )}
          <span className="text-sm font-medium text-foreground flex-1">
            {section.name}
            <span className={`ml-2 text-[10px] px-1.5 py-0.5 rounded ${kindColor}`}>
              {kindLabel}
            </span>
            {!section.enabled && (
              <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                disabled
              </span>
            )}
            {(section.name === "SOUL.md" || section.name === "IDENTITY.md" || section.name === "TOOLS.md") && (
              <span className="ml-1.5 text-[10px] text-muted-foreground italic">
                we use ROLE.md instead
              </span>
            )}
          </span>
          {section.chars > 0 ? (
            <span className="text-xs font-mono text-muted-foreground tabular-nums">
              {formatCount(section.chars)} chars
              <span className="mx-1.5 text-border">|</span>
              ~{formatCount(section.tokens)} tok
            </span>
          ) : section.chars === -1 ? (
            <span className="text-xs text-muted-foreground">dynamic</span>
          ) : (
            <span className="text-xs text-muted-foreground italic">missing</span>
          )}
          {onRemove && (
            <button
              onClick={(e) => { e.stopPropagation(); onRemove(); }}
              className="p-1 ml-1 text-muted-foreground hover:text-destructive transition-colors shrink-0"
              title="Remove custom file"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </button>
      </div>
      {open && section.content != null && (
        <div className="border-t border-border">
          <div className="px-4 py-3 text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm max-h-[500px] overflow-y-auto">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{section.content}</ReactMarkdown>
          </div>
        </div>
      )}
      {open && section.content == null && section.chars === -1 && (
        <div className="border-t border-border px-4 py-3 text-sm text-muted-foreground italic">
          Dynamic content -- injected at runtime based on agent state.
        </div>
      )}
      {open && section.content == null && section.chars === 0 && (
        <div className="border-t border-border px-4 py-3 text-sm text-muted-foreground italic">
          File not found in workspace.
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool schema section
// ---------------------------------------------------------------------------

function ToolSchemaSection({ toolEstimate, globalToolsConfig }: {
  toolEstimate: ReturnType<typeof estimateToolTokens>;
  globalToolsConfig?: ToolsConfig;
}) {
  const [expanded, setExpanded] = useState(false);
  const isDenyAll = toolEstimate.profile === "none" && toolEstimate.toolCount === 0;

  return (
    <div className="border border-border rounded-xl overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
        )}
        <Wrench className="w-4 h-4 text-muted-foreground shrink-0" />
        <span className="text-sm font-medium text-foreground flex-1">
          {isDenyAll ? "No tools" : `${toolEstimate.profile} profile`}
          <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400">
            injected every turn
          </span>
        </span>
        <span className="text-xs font-mono text-muted-foreground tabular-nums">
          {toolEstimate.toolCount} tools
          <span className="mx-1.5 text-border">|</span>
          ~{formatCount(toolEstimate.tokenEstimate)} tok
        </span>
      </button>
      {expanded && (
        <div className="border-t border-border">
          {isDenyAll ? (
            <div className="px-4 py-3 text-sm text-muted-foreground italic">
              All tools denied. This agent cannot use any tools.
            </div>
          ) : (
            <div className="px-4 py-3 space-y-3">
              {toolEstimate.builtinTools.length > 0 && (
                <div>
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1.5">
                    Built-in ({toolEstimate.profile})
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {toolEstimate.builtinTools.map(t => (
                      <span key={t} className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{t}</span>
                    ))}
                  </div>
                </div>
              )}
              {toolEstimate.categories.length > 0 && (
                <div>
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1.5">
                    Plugin tools
                  </div>
                  <div className="space-y-2">
                    {toolEstimate.categories.map(cat => (
                      <div key={cat.name}>
                        <div className="text-[11px] text-muted-foreground mb-1">{cat.name}</div>
                        <div className="flex flex-wrap gap-1.5">
                          {cat.tools.map(t => (
                            <span key={t} className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-primary/5 text-foreground/70">{t}</span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {globalToolsConfig?.deny && globalToolsConfig.deny.length > 0 && (
                <div className="text-[11px] font-mono text-muted-foreground pt-1 border-t border-border">
                  global deny: {globalToolsConfig.deny.join(", ")}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Base prompt mode selector (compact)
// ---------------------------------------------------------------------------

const BASE_PROMPT_MODES = [
  { value: "full", label: "Full", desc: "Standard system prompt" },
  { value: "minimal", label: "Minimal", desc: "Bare minimum" },
  { value: "none", label: "None", desc: "Passthrough" },
  { value: "custom", label: "Custom", desc: "Your own prompt" },
] as const;

// ---------------------------------------------------------------------------
// Collapsible section wrapper
// ---------------------------------------------------------------------------

function Section({
  title,
  children,
  defaultOpen = true,
  badge,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  badge?: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 py-2 text-left"
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
        )}
        <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</span>
        {badge}
      </button>
      {open && <div className="space-y-2">{children}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface PromptTabProps {
  agentId: string;
  profile?: AgentProfile;
  globalToolsConfig?: ToolsConfig;
  agents: Array<{ id: string; name?: string }>;
}

export function PromptTab({ agentId, profile, globalToolsConfig, agents }: PromptTabProps) {
  const gw = useContext(GatewayContext);

  // Config state (for editing)
  const { config: loadedConfig, isDefault, availableFiles, loading: configLoading, refetch: refetchConfig } = usePromptConfig(agentId);

  // Inspect state (for display)
  const { sections: inspectSections, basePromptMode, capturedInput, loading: inspectLoading, refetch: refetchInspect } = usePromptInspect(agentId);

  // Skills
  const { provisionSkillNames, preloadSkillNames, allSkillNames } = useMemo(() => {
    const provision = profile?.provisionSkills ?? [];
    const preload = profile?.preloadSkills ?? [];
    const provisionSet = new Set(provision);
    const dedupedPreload = preload.filter((s: string) => !provisionSet.has(s));
    return {
      provisionSkillNames: provision,
      preloadSkillNames: dedupedPreload,
      allSkillNames: [...provision, ...dedupedPreload],
    };
  }, [profile?.provisionSkills, profile?.preloadSkills]);

  const { data: skillContentMap, loading: skillsLoading } = useSkillsContent(allSkillNames);

  // Draft config state
  const [draft, setDraft] = useState<PromptConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [customFilePath, setCustomFilePath] = useState("");
  const [copyFromAgent, setCopyFromAgent] = useState("");
  const [capturing, setCapturing] = useState(false);

  // Sync draft from loaded config
  useEffect(() => {
    if (loadedConfig) setDraft(structuredClone(loadedConfig));
  }, [loadedConfig]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);

  // Separate sections by type
  // Merge inspect sections with draft state so toggles reflect local changes immediately
  const bootstrapSections = useMemo(() => {
    const raw = inspectSections.filter(s => s.kind === "bootstrap" || s.kind === "custom");
    if (!draft) return raw;
    return raw
      .filter(s => s.kind !== "custom" || draft.bootstrap.custom.some(c => c.path === s.name))
      .map(s => {
        if (s.kind === "bootstrap" && s.name in draft.bootstrap.standard) {
          return { ...s, enabled: draft.bootstrap.standard[s.name] !== false };
        }
        if (s.kind === "custom") {
          const match = draft.bootstrap.custom.find(c => c.path === s.name);
          if (match) return { ...s, enabled: match.enabled };
        }
        return s;
      });
  }, [inspectSections, draft]);
  // Token totals
  const bootstrapTokens = useMemo(
    () => bootstrapSections.filter(s => s.enabled && s.chars > 0).reduce((sum, s) => sum + s.tokens, 0),
    [bootstrapSections],
  );

  const toolEstimate = useMemo(
    () => estimateToolTokens(profile?.toolsConfig, globalToolsConfig),
    [profile?.toolsConfig, globalToolsConfig],
  );

  const skillTokens = useMemo(() => {
    let total = 0;
    for (const name of allSkillNames) {
      const sc = skillContentMap.get(name);
      total += sc ? estimateTokens(sc.charCount) : 0;
    }
    return total;
  }, [allSkillNames, skillContentMap]);

  const totalTokens = bootstrapTokens + toolEstimate.tokenEstimate + skillTokens;
  const enabledFileCount = bootstrapSections.filter(s => s.enabled && s.chars > 0).length;

  // Config helpers
  const hasChanges = draft && JSON.stringify(draft) !== JSON.stringify(loadedConfig);

  const updateDraft = (fn: (d: PromptConfig) => void) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = structuredClone(prev);
      fn(next);
      return next;
    });
  };

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await savePromptConfig(gw, agentId, draft);
      refetchConfig();
      refetchInspect();
      showToast("Saved");
    } catch (err: any) {
      showToast(`Error: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    try {
      const defaults = await getPromptConfigDefaults(gw);
      const role = agentId === "passthrough" ? "passthrough" : agentId === "coordinator" ? "coordinator" : agentId === "main" ? "main" : "worker";
      const defaultConfig = defaults[role];
      if (defaultConfig) {
        setDraft(structuredClone(defaultConfig));
        showToast("Reset to defaults (unsaved)");
      }
    } catch (err: any) {
      showToast(`Error: ${err.message}`);
    }
  };

  const handleCopy = async () => {
    if (!copyFromAgent) return;
    try {
      await copyPromptConfig(gw, copyFromAgent, agentId);
      refetchConfig();
      refetchInspect();
      showToast(`Copied from ${copyFromAgent}`);
      setCopyFromAgent("");
    } catch (err: any) {
      showToast(`Error: ${err.message}`);
    }
  };

  const handleCapture = async () => {
    setCapturing(true);
    try {
      // Record the time before sending so we can detect a *new* capture
      const captureStartedAt = Date.now();

      // Send a lightweight message to trigger the llm_input hook.
      // Track the promise so we can surface errors instead of swallowing them.
      let agentError: string | null = null;
      const agentPromise = gw.request("agent", {
        message: "REPLY_OK",
        agentId,
        idempotencyKey: crypto.randomUUID(),
      }).catch((err: any) => { agentError = err?.message ?? String(err); });

      // Poll for a fresh capture (hook fires within ~2-5s of the LLM call starting)
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 2500));
        const res = await gw.request("prompt-config.system-prompt", { agentId }) as any;
        if (res.ok && res.payload?.systemPrompt && res.payload.capturedAt >= captureStartedAt) {
          refetchInspect();
          showToast("Prompt captured");
          setCapturing(false);
          return;
        }
      }

      // Poll exhausted -- check if the agent request itself failed
      await agentPromise;
      if (agentError) {
        showToast(`Capture failed: agent error: ${agentError}`);
      } else {
        // Agent accepted but hook never fired -- possibly auth failure, session
        // lock, or the LLM call errored before the hook ran.
        showToast("Capture timed out -- the agent may have errored before reaching the LLM call. Check gateway logs.");
      }
    } catch (err: any) {
      showToast(`Capture failed: ${err.message}`);
    } finally {
      setCapturing(false);
    }
  };

  const toggleBootstrapFile = (name: string, enabled: boolean) => {
    updateDraft((d) => {
      // Check if it's a custom file first
      const customIdx = d.bootstrap.custom.findIndex(c => c.path === name);
      if (customIdx >= 0) {
        d.bootstrap.custom[customIdx].enabled = enabled;
      } else {
        d.bootstrap.standard[name] = enabled;
      }
    });
  };

  const removeCustomFileByPath = (path: string) => {
    updateDraft((d) => {
      d.bootstrap.custom = d.bootstrap.custom.filter(c => c.path !== path);
    });
  };

  const addCustomFile = () => {
    const trimmed = customFilePath.trim();
    if (!trimmed) return;
    if (draft?.bootstrap.custom.some((c) => c.path === trimmed)) return;
    updateDraft((d) => {
      d.bootstrap.custom.push({ path: trimmed, enabled: true });
    });
    setCustomFilePath("");
  };


  const isLoading = configLoading || inspectLoading;

  if (isLoading && inspectSections.length === 0 && !draft) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading prompt data...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Toast */}
      {toast && (
        <div className="fixed top-4 right-4 z-50 bg-foreground text-background px-4 py-2 rounded-lg text-sm shadow-lg">
          {toast}
        </div>
      )}

      {/* Header row: status + actions */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Base prompt: <span className="font-medium text-foreground">{basePromptMode}</span></span>
          {isDefault && (
            <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400">
              defaults
            </span>
          )}
          {hasChanges && (
            <span className="px-2 py-0.5 rounded bg-primary/10 text-primary">
              unsaved
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleCapture}
            disabled={capturing}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
            title="Send a probe message to capture the full system prompt"
          >
            {capturing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
            Capture
          </button>
          <button
            onClick={() => { refetchConfig(); refetchInspect(); }}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Summary stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Bootstrap files</div>
          <div className="text-lg font-semibold text-foreground tabular-nums">~{bootstrapTokens.toLocaleString()} tok</div>
          <div className="text-[10px] text-muted-foreground mt-0.5">{enabledFileCount} files enabled</div>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Tool schemas</div>
          <div className="text-lg font-semibold text-foreground tabular-nums">~{toolEstimate.tokenEstimate.toLocaleString()} tok</div>
          <div className="text-[10px] text-muted-foreground mt-0.5">~{toolEstimate.toolCount} tools ({toolEstimate.profile})</div>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Skills</div>
          <div className="text-lg font-semibold text-foreground tabular-nums">~{skillTokens.toLocaleString()} tok</div>
          <div className="text-[10px] text-muted-foreground mt-0.5">{allSkillNames.length} skills</div>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Total</div>
          <div className="text-lg font-semibold text-foreground tabular-nums">~{totalTokens.toLocaleString()} tok</div>
          <div className="text-[10px] text-muted-foreground mt-0.5">bootstrap + tools + skills</div>
        </div>
      </div>

      {/* Captured LLM input */}
      <Section title="Captured LLM input" defaultOpen={false} badge={
        capturedInput ? (
          <span className="text-[10px] font-mono text-muted-foreground ml-2">
            {capturedInput.model && `${capturedInput.provider}/${capturedInput.model} | `}
            {formatCount(capturedInput.content.length)} chars | ~{formatCount(estimateTokens(capturedInput.content.length))} tok | {formatTimeAgo(capturedInput.capturedAt)}
          </span>
        ) : (
          <span className="text-[10px] text-muted-foreground italic ml-2">not captured</span>
        )
      }>
        {capturedInput ? (
          <div className="space-y-2">
            {/* Metadata bar */}
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              {capturedInput.provider && capturedInput.model && (
                <span className="px-2 py-0.5 rounded bg-muted font-mono">{capturedInput.provider}/{capturedInput.model}</span>
              )}
              <span className="px-2 py-0.5 rounded bg-muted">{capturedInput.historyCount} history messages</span>
              {capturedInput.imagesCount > 0 && (
                <span className="px-2 py-0.5 rounded bg-muted">{capturedInput.imagesCount} images</span>
              )}
              <span className="px-2 py-0.5 rounded bg-muted">system: {formatCount(capturedInput.content.length)} chars</span>
              {capturedInput.userPrompt && (
                <span className="px-2 py-0.5 rounded bg-muted">user: {formatCount(capturedInput.userPrompt.length)} chars</span>
              )}
            </div>

            {/* System prompt */}
            <div className="border border-border rounded-xl overflow-hidden">
              <div className="px-3 py-1.5 bg-muted/50 border-b border-border flex items-center justify-between">
                <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  System prompt
                </span>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(capturedInput.content);
                    showToast("Copied to clipboard");
                  }}
                  className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                  title="Copy system prompt"
                >
                  <Copy className="w-3 h-3" />
                  Copy
                </button>
              </div>
              <div className="px-4 py-3 text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm max-h-[600px] overflow-y-auto">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{capturedInput.content}</ReactMarkdown>
              </div>
            </div>

            {/* User prompt */}
            {capturedInput.userPrompt && (
              <div className="border border-border rounded-xl overflow-hidden">
                <div className="px-3 py-1.5 bg-muted/50 border-b border-border text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  User message
                </div>
                <div className="px-4 py-3 text-sm prose prose-sm dark:prose-invert max-w-none max-h-[300px] overflow-y-auto">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{capturedInput.userPrompt}</ReactMarkdown>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="border border-border rounded-xl px-4 py-3 text-sm text-muted-foreground">
            Click <strong>Capture</strong> above to send a probe message and record the full LLM input.
            This sends "REPLY_OK" to the agent and captures the exact system prompt and user message the LLM receives.
          </div>
        )}
      </Section>

      {/* Base prompt mode */}
      {draft && (
        <Section title="Base prompt mode">
          <div className="grid grid-cols-4 gap-2">
            {BASE_PROMPT_MODES.map((mode) => (
              <button
                key={mode.value}
                onClick={() => updateDraft((d) => { d.basePrompt.mode = mode.value; })}
                className={`px-3 py-2 rounded-lg text-left text-sm border transition-colors ${
                  draft.basePrompt.mode === mode.value
                    ? "border-primary bg-primary/5 text-foreground"
                    : "border-border text-muted-foreground hover:bg-accent/50"
                }`}
              >
                <div className="font-medium text-xs">{mode.label}</div>
                <div className="text-[10px]">{mode.desc}</div>
              </button>
            ))}
          </div>
          {draft.basePrompt.mode === "custom" && (
            <textarea
              value={draft.basePrompt.customText ?? ""}
              onChange={(e) => updateDraft((d) => { d.basePrompt.customText = e.target.value; })}
              placeholder="Enter custom system prompt..."
              className="w-full h-32 px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y font-mono mt-2"
            />
          )}
        </Section>
      )}

      {/* Bootstrap files (with toggles + content preview) */}
      {bootstrapSections.length > 0 && (
        <Section title="Bootstrap files" badge={
          <span className="text-[10px] font-mono text-muted-foreground ml-2">
            ~{formatCount(bootstrapTokens)} tok
          </span>
        }>
          {bootstrapSections.map((section) => (
            <ToggleableFileSection
              key={section.name}
              section={section}
              toggleEnabled={toggleBootstrapFile}
              onRemove={section.kind === "custom" ? () => removeCustomFileByPath(section.name) : undefined}
            />
          ))}
        </Section>
      )}

      {/* Add custom file */}
      {draft && (
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={customFilePath}
            onChange={(e) => setCustomFilePath(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addCustomFile()}
            placeholder="Add custom file path..."
            className="flex-1 px-3 py-1.5 text-sm rounded-lg border border-border bg-background text-foreground"
          />
          <button
            onClick={addCustomFile}
            disabled={!customFilePath.trim()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm text-muted-foreground hover:text-primary hover:bg-accent/50 transition-colors disabled:opacity-30"
          >
            <Plus className="w-4 h-4" />
            Add
          </button>
        </div>
      )}

      {/* Plugin context */}
      {draft && (
        <Section title="Plugin context">
          <div className="space-y-1 border border-border rounded-xl p-3">
            {([
              { key: "jobContext" as const, label: "Job Context", desc: "Inject job/task context" },
              { key: "skillPreload" as const, label: "Skill Preloading", desc: "Inject skill read directives" },
            ]).map(({ key, label, desc }) => (
              <button
                key={key}
                onClick={() => updateDraft((d) => { (d.plugin as any)[key] = !d.plugin[key]; })}
                className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-accent/50 transition-colors rounded-lg"
              >
                {draft.plugin[key] ? (
                  <ToggleRight className="w-7 h-7 text-primary shrink-0" />
                ) : (
                  <ToggleLeft className="w-7 h-7 text-muted-foreground shrink-0" />
                )}
                <div className="flex-1">
                  <span className={`text-sm ${draft.plugin[key] ? "text-foreground" : "text-muted-foreground"}`}>{label}</span>
                  <span className="block text-xs text-muted-foreground">{desc}</span>
                </div>
              </button>
            ))}
          </div>
        </Section>
      )}

      {/* Tool schemas */}
      <Section title="Tool schemas">
        <ToolSchemaSection toolEstimate={toolEstimate} globalToolsConfig={globalToolsConfig} />
      </Section>

      {/* Skills */}
      {allSkillNames.length > 0 && (
        <Section title="Skills" badge={
          <span className="text-[10px] font-mono text-muted-foreground ml-2">
            ~{formatCount(skillTokens)} tok
          </span>
        }>
          {provisionSkillNames.map((name: string) => {
            const sc = skillContentMap.get(name);
            return (
              <ToggleableFileSection key={`prov-${name}`} section={{
                name,
                kind: "bootstrap",
                chars: sc?.charCount ?? 0,
                tokens: sc ? estimateTokens(sc.charCount) : 0,
                enabled: true,
                content: sc?.content ?? null,
              }} />
            );
          })}
          {preloadSkillNames.map((name: string) => {
            const sc = skillContentMap.get(name);
            return (
              <ToggleableFileSection key={`pre-${name}`} section={{
                name,
                kind: "custom",
                chars: sc?.charCount ?? 0,
                tokens: sc ? estimateTokens(sc.charCount) : 0,
                enabled: true,
                content: sc?.content ?? null,
              }} />
            );
          })}
          {skillsLoading && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground justify-center py-2">
              <Loader2 className="w-3 h-3 animate-spin" />
              Loading skill content...
            </div>
          )}
        </Section>
      )}

      {/* Save / Reset / Copy actions */}
      <div className="flex items-center gap-2 pt-2 border-t border-border">
        <button
          onClick={handleSave}
          disabled={!hasChanges || saving}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40 transition-colors"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save
        </button>

        <button
          onClick={handleReset}
          className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors"
        >
          <RotateCcw className="w-4 h-4" />
          Reset
        </button>

        <div className="flex-1" />

        <select
          value={copyFromAgent}
          onChange={(e) => setCopyFromAgent(e.target.value)}
          className="px-2 py-1.5 text-sm rounded-lg border border-border bg-background text-foreground"
        >
          <option value="">Copy from...</option>
          {agents
            .filter((a) => a.id !== agentId)
            .map((a) => (
              <option key={a.id} value={a.id}>{a.name ?? a.id}</option>
            ))}
        </select>
        <button
          onClick={handleCopy}
          disabled={!copyFromAgent}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-accent/50 disabled:opacity-30 transition-colors"
        >
          <Copy className="w-4 h-4" />
          Copy
        </button>
      </div>
    </div>
  );
}
