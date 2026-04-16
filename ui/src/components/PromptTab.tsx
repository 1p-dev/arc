import { useState, useMemo, useEffect, useContext, useCallback, useRef } from "react";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  ToggleLeft,
  ToggleRight,
  Plus,
  Trash2,
  RotateCcw,
  Copy,
  Save,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AgentProfile } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import {
  type PromptConfig,
  usePromptConfig,
  useSkillList,
  savePromptConfig,
  copyPromptConfig,
  getPromptConfigDefaults,
  getSkillDefaults,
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

interface CapturedTool {
  name: string;
  description: string;
  schema: unknown;
}

interface CapturedLlmInput {
  content: string;       // systemPrompt
  userPrompt: string;
  historyCount: number;
  provider: string;
  model: string;
  imagesCount: number;
  tools: CapturedTool[];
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
            tools: Array.isArray(bsp.tools) ? bsp.tools as CapturedTool[] : [],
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
// Base prompt mode selector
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
  action,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  badge?: React.ReactNode;
  action?: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <div className="flex items-center">
        <button
          onClick={() => setOpen(!open)}
          className="flex-1 flex items-center gap-2 py-2 text-left"
        >
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
          )}
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</span>
          {badge}
        </button>
        {action}
      </div>
      {open && <div className="space-y-2">{children}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Prompt summary card (top of page)
// ---------------------------------------------------------------------------

import { Zap } from "lucide-react";

function PromptSummaryCard({
  capturedInput,
  capturedChars,
  capturedTokens,
  estimatedChars,
  estimatedTokensTotal,
  capturing,
  onCapture,
  onCopy,
}: {
  capturedInput: CapturedLlmInput | null;
  capturedChars: number;
  capturedTokens: number;
  estimatedChars: number;
  estimatedTokensTotal: number;
  capturing: boolean;
  onCapture: () => void;
  onCopy: (text: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="border border-border rounded-xl overflow-hidden bg-muted/30">
      {/* Summary row -- clickable to expand/collapse */}
      <div
        onClick={() => capturedInput && setExpanded(!expanded)}
        className={`flex items-center gap-4 p-4 ${capturedInput ? "cursor-pointer hover:bg-accent/30 transition-colors" : ""}`}
      >
        {/* Chevron */}
        <div className={`shrink-0 ${!capturedInput ? "opacity-30" : ""}`}>
          {expanded ? (
            <ChevronDown className="w-5 h-5 text-muted-foreground" />
          ) : (
            <ChevronRight className="w-5 h-5 text-muted-foreground" />
          )}
        </div>

        {/* Size stats */}
        <div className="flex-1 flex flex-wrap items-center gap-4 sm:gap-6 min-w-0">
          {capturedInput ? (
            <>
              <div>
                <div className="text-2xl font-semibold tabular-nums">{formatCount(capturedChars)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">chars</div>
              </div>
              <div>
                <div className="text-2xl font-semibold tabular-nums">~{formatCount(capturedTokens)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">tokens</div>
              </div>
              {capturedInput.model && (
                <div className="text-xs font-mono text-muted-foreground px-2 py-1 rounded bg-muted truncate max-w-full">
                  {capturedInput.provider}/{capturedInput.model}
                </div>
              )}
              <div className="text-[10px] text-muted-foreground">
                captured {formatTimeAgo(capturedInput.capturedAt)}
              </div>
            </>
          ) : (
            <>
              <div>
                <div className="text-2xl font-semibold tabular-nums text-muted-foreground">~{formatCount(estimatedChars)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">chars (est.)</div>
              </div>
              <div>
                <div className="text-2xl font-semibold tabular-nums text-muted-foreground">~{formatCount(estimatedTokensTotal)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">tokens (est.)</div>
              </div>
              <div className="text-[10px] text-muted-foreground italic">
                no capture yet -- estimates from config
              </div>
            </>
          )}
        </div>

        {/* Capture button */}
        <button
          onClick={(e) => { e.stopPropagation(); onCapture(); }}
          disabled={capturing}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium border border-border text-foreground hover:bg-accent/50 transition-colors disabled:opacity-50"
          title="Send a probe message to capture the full system prompt"
        >
          {capturing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />}
          {capturing ? "Capturing..." : "Capture"}
        </button>
      </div>

      {/* Expanded: captured LLM input */}
      {expanded && capturedInput && (
        <div className="border-t border-border p-4 space-y-2">
          {/* Header row: label, metadata pills, copy */}
          <div className="flex items-center gap-2 pb-3 mb-3 border-b border-border text-xs text-muted-foreground">
            <span className="text-[11px] font-medium uppercase tracking-wide">System prompt</span>
            {capturedInput.provider && capturedInput.model && (
              <span className="px-2 py-0.5 rounded bg-muted font-mono">{capturedInput.provider}/{capturedInput.model}</span>
            )}
            <span className="px-2 py-0.5 rounded bg-muted">{capturedInput.historyCount} history</span>
            {capturedInput.imagesCount > 0 && (
              <span className="px-2 py-0.5 rounded bg-muted">{capturedInput.imagesCount} images</span>
            )}
            <span className="px-2 py-0.5 rounded bg-muted">system: {formatCount(capturedInput.content.length)}</span>
            {capturedInput.userPrompt && (
              <span className="px-2 py-0.5 rounded bg-muted">user: {formatCount(capturedInput.userPrompt.length)}</span>
            )}
            {capturedInput.tools.length > 0 && (
              <span className="px-2 py-0.5 rounded bg-muted">{capturedInput.tools.length} tools</span>
            )}
            <div className="flex-1" />
            <button
              onClick={() => onCopy(capturedInput.content)}
              className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
              title="Copy system prompt"
            >
              <Copy className="w-3 h-3" />
              Copy
            </button>
          </div>

          {/* System prompt content -- isolate prose to prevent style bleed */}
          <div className="isolate text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm [&>*:last-child]:mb-0">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{capturedInput.content}</ReactMarkdown>
          </div>

          {/* Captured tool schemas */}
          {capturedInput.tools.length > 0 && (
            <CapturedToolsSection tools={capturedInput.tools} onCopy={onCopy} />
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Captured tool schemas -- expandable list under the system prompt
// ---------------------------------------------------------------------------

function estimateSchemaTokens(tool: CapturedTool): number {
  const descLen = tool.description.length;
  const schemaLen = tool.schema ? JSON.stringify(tool.schema).length : 0;
  return Math.ceil((descLen + schemaLen) / 3.5);
}

function CapturedToolsSection({
  tools,
  onCopy,
}: {
  tools: CapturedTool[];
  onCopy: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);

  const totalTokens = useMemo(
    () => tools.reduce((sum, t) => sum + estimateSchemaTokens(t), 0),
    [tools],
  );

  const sorted = useMemo(
    () => [...tools].sort((a, b) => a.name.localeCompare(b.name)),
    [tools],
  );

  return (
    <div className="mt-4 pt-4 border-t border-border">
      <div className="flex items-center gap-2">
        <button
          onClick={() => setOpen(!open)}
          className="flex-1 flex items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
          )}
          <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Tools sent to model
          </span>
          <span className="text-[10px] font-mono text-muted-foreground">
            {tools.length} schemas · ~{formatCount(totalTokens)} tok
          </span>
        </button>
        <button
          onClick={() => onCopy(JSON.stringify(sorted, null, 2))}
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
          title="Copy all tool schemas as JSON"
        >
          <Copy className="w-3 h-3" />
          Copy
        </button>
      </div>

      {open && (
        <div className="mt-2 space-y-1">
          {sorted.map((tool) => {
            const isOpen = expandedTool === tool.name;
            const toolTokens = estimateSchemaTokens(tool);
            return (
              <div
                key={tool.name}
                className="border border-border rounded-lg overflow-hidden"
              >
                <button
                  onClick={() => setExpandedTool(isOpen ? null : tool.name)}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-accent/50 transition-colors"
                >
                  {isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  )}
                  <span className="text-sm font-mono text-foreground">{tool.name}</span>
                  <span className="flex-1 truncate text-xs text-muted-foreground">
                    {tool.description.split("\n")[0]}
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
                    ~{formatCount(toolTokens)} tok
                  </span>
                </button>
                {isOpen && (
                  <div className="border-t border-border px-3 py-2 space-y-2 bg-muted/20">
                    {tool.description && (
                      <div>
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">Description</div>
                        <pre className="text-xs font-mono whitespace-pre-wrap text-foreground/90 max-h-48 overflow-y-auto">{tool.description}</pre>
                      </div>
                    )}
                    {tool.schema && (
                      <div>
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">Schema</div>
                        <pre className="text-xs font-mono whitespace-pre-wrap text-foreground/90 max-h-64 overflow-y-auto">{JSON.stringify(tool.schema, null, 2)}</pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface PromptTabProps {
  agentId: string;
  profile?: AgentProfile;
  agents: Array<{ id: string; name?: string }>;
}

export function PromptTab({ agentId, profile, agents }: PromptTabProps) {
  const gw = useContext(GatewayContext);

  // Config state (for editing)
  const { config: loadedConfig, isDefault, loading: configLoading, refetch: refetchConfig } = usePromptConfig(agentId);

  // Inspect state (for display)
  const { sections: inspectSections, capturedInput, loading: inspectLoading, refetch: refetchInspect } = usePromptInspect(agentId);

  // Skills -- tiered visibility
  const allSkills = useSkillList();
  const allSkillNames = useMemo(() => allSkills.map((s) => s.name), [allSkills]);

  // Draft config state
  const [draft, setDraft] = useState<PromptConfig | null>(null);

  // Effective skills -- resolve role defaults when draft has empty arrays
  const [effectiveForceLoaded, setEffectiveForceLoaded] = useState<string[]>([]);
  const [effectiveHinted, setEffectiveHinted] = useState<string[]>([]);

  useEffect(() => {
    const raw = draft?.skills;
    if (raw && (raw.forceLoaded.length > 0 || raw.hinted.length > 0)) {
      setEffectiveForceLoaded(raw.forceLoaded);
      setEffectiveHinted(raw.hinted);
    } else {
      getSkillDefaults(gw, agentId).then((defaults) => {
        setEffectiveForceLoaded(defaults.forceLoaded);
        setEffectiveHinted(defaults.hinted);
      });
    }
  }, [draft?.skills, gw, agentId]);

  const { data: skillContentMap } = useSkillsContent(effectiveForceLoaded);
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

  const bootstrapTokens = useMemo(
    () => bootstrapSections.filter(s => s.enabled && s.chars > 0).reduce((sum, s) => sum + s.tokens, 0),
    [bootstrapSections],
  );

  const skillTokens = useMemo(() => {
    let total = 0;
    // Force-loaded: full content tokens
    for (const name of effectiveForceLoaded) {
      const sc = skillContentMap.get(name);
      total += sc ? estimateTokens(sc.charCount) : 0;
    }
    // Hinted: ~25 tokens per skill (name + description line)
    total += effectiveHinted.length * 25;
    return total;
  }, [effectiveForceLoaded, effectiveHinted, skillContentMap]);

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
      const captureStartedAt = Date.now();
      let agentError: string | null = null;
      const agentPromise = gw.request("agent", {
        message: "REPLY_OK",
        agentId,
        idempotencyKey: crypto.randomUUID(),
      }).catch((err: any) => { agentError = err?.message ?? String(err); });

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

      await agentPromise;
      if (agentError) {
        showToast(`Capture failed: agent error: ${agentError}`);
      } else {
        showToast("Capture timed out -- check gateway logs.");
      }
    } catch (err: any) {
      showToast(`Capture failed: ${err.message}`);
    } finally {
      setCapturing(false);
    }
  };

  const toggleBootstrapFile = (name: string, enabled: boolean) => {
    updateDraft((d) => {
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

  // Compute totals for the summary card
  const capturedChars = capturedInput?.content.length ?? 0;
  const capturedTokens = capturedInput ? estimateTokens(capturedChars) : 0;
  const estimatedChars = bootstrapSections.filter(s => s.enabled && s.chars > 0).reduce((sum, s) => sum + s.chars, 0);
  const estimatedTokensTotal = bootstrapTokens + skillTokens;

  return (
    <div className="space-y-5">
      {/* Toast */}
      {toast && (
        <div className="fixed top-4 right-4 z-50 bg-foreground text-background px-4 py-2 rounded-lg text-sm shadow-lg">
          {toast}
        </div>
      )}

      {/* Prompt size summary card with expandable captured input */}
      <PromptSummaryCard
        capturedInput={capturedInput}
        capturedChars={capturedChars}
        capturedTokens={capturedTokens}
        estimatedChars={estimatedChars}
        estimatedTokensTotal={estimatedTokensTotal}
        capturing={capturing}
        onCapture={handleCapture}
        onCopy={(text) => { navigator.clipboard.writeText(text); showToast("Copied to clipboard"); }}
      />

      {/* Base prompt mode */}
      {draft && (
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Base prompt</span>
            {isDefault && (
              <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400">
                defaults
              </span>
            )}
            {hasChanges && (
              <span className="text-[10px] px-2 py-0.5 rounded bg-primary/10 text-primary">
                unsaved
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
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
        </div>
      )}

      {/* Bootstrap files -- hidden when base prompt is none/custom (nothing to inject into) */}
      {draft && (draft.basePrompt.mode === "full" || draft.basePrompt.mode === "minimal") && bootstrapSections.length > 0 && (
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
      {draft && (draft.basePrompt.mode === "full" || draft.basePrompt.mode === "minimal") && (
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

      {/* Plugin context -- hidden when base prompt is none/custom */}
      {draft && (draft.basePrompt.mode === "full" || draft.basePrompt.mode === "minimal") && (
        <Section title="Plugin context">
          <div className="space-y-1 border border-border rounded-xl p-3">
            {([
              { key: "jobContext" as const, label: "Job Context", desc: "Inject job/task context" },
              { key: "skillPreload" as const, label: "Skills in Prompt", desc: "Inject force-loaded and hinted skills" },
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

      {/* Skills summary (read-only -- manage via Skills tab) */}
      {draft && (draft.basePrompt.mode === "full" || draft.basePrompt.mode === "minimal") && (
        <Section title="Skills" badge={
          <span className="text-[10px] font-mono text-muted-foreground ml-2">
            ~{formatCount(skillTokens)} tok
          </span>
        }>
          <div className="text-xs text-muted-foreground space-y-1">
            <p>{effectiveForceLoaded.length} force-loaded, {effectiveHinted.length} hinted, {allSkillNames.length - effectiveForceLoaded.length - effectiveHinted.length} discoverable</p>
            <p>Manage skills in the <span className="font-medium text-foreground">Skills</span> tab.</p>
          </div>
        </Section>
      )}

      {/* Save / Reset / Copy actions */}
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border">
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

        <div className="flex-1 min-w-0" />

        <select
          value={copyFromAgent}
          onChange={(e) => setCopyFromAgent(e.target.value)}
          className="px-2 py-1.5 text-sm rounded-lg border border-border bg-background text-foreground min-w-0"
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
