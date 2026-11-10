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

import { estimateTokens, formatCount } from "@/lib/estimateTokens";
import { bootstrapSectionsFor } from "@/lib/promptBootstrapSections";
import { type AssembledTool, type PromptAssembly, usePromptAssembly } from "@/hooks/usePromptAssembly";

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

interface SkillContent {
  name: string;
  content: string;
  charCount: number;
}

// ---------------------------------------------------------------------------
// Hook: fetch inspect data from runtime
// ---------------------------------------------------------------------------

/** The bootstrap files and plugin flags. The system prompt and tools card no
 *  longer reads this answer's capture half: it shows a dry run of the real
 *  pipeline instead (`usePromptAssembly`), and per-turn captures live in
 *  Admin > Observe. */
function usePromptInspect(agentId: string | undefined): {
  sections: InspectSection[];
  basePromptMode: string;
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sections, setSections] = useState<InspectSection[]>([]);
  const [basePromptMode, setBasePromptMode] = useState("full");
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
      (res) => {
        if (id !== fetchRef.current) return;
        if (res.ok && res.payload) {
          const payload = res.payload as { sections?: unknown[]; basePromptMode?: string };
          setSections((payload.sections as InspectSection[]) ?? []);
          setBasePromptMode(payload.basePromptMode ?? "full");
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

  return { sections, basePromptMode, loading, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Hook: fetch skill content
// ---------------------------------------------------------------------------

function useSkillsContent(names: string[], agentId?: string): { data: Map<string, SkillContent>; loading: boolean } {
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
    gw.request("skills.content", { names, agentId }).then(
      (res) => {
        const payload = res.payload as { skills?: SkillContent[] } | undefined;
        if (res.ok && payload?.skills) {
          const map = new Map<string, SkillContent>();
          for (const s of payload.skills) {
            map.set(s.name, s);
          }
          setData(map);
        }
        setLoading(false);
      },
      () => { setLoading(false); },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gw, namesKey, agentId]);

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
    section.kind === "bootstrap" ? "bg-muted text-muted-foreground" :
    section.kind === "custom" ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]" :
    "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]";

  return (
    <div className={`border border-border rounded-xl ${!section.enabled ? "opacity-50" : ""}`}>
      <div className={`flex items-center overflow-hidden ${open ? "rounded-t-xl" : "rounded-xl"}`}>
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
          <div className="px-4 py-3 text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm">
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

import { RefreshCw } from "lucide-react";

const CALL_TOKENS_HINT =
  "Estimate of the system prompt and the tools sent in full. A real call adds the conversation, and this estimate runs high.";

/** Kilobytes to one decimal place under 100 KB, whole above. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb < 100 ? kb.toFixed(1) : Math.round(kb)} KB`;
}

function PromptSummaryCard({
  assembly,
  assembling,
  assemblyError,
  estimatedChars,
  estimatedTokensTotal,
  onRebuild,
}: {
  assembly: PromptAssembly | null;
  assembling: boolean;
  assemblyError: string | null;
  estimatedChars: number;
  estimatedTokensTotal: number;
  onRebuild: () => void;
}) {
  const counts = assembly?.counts;
  const deferred = counts?.deferredTools;

  return (
    <div className="border border-border rounded-xl overflow-hidden bg-muted/30">
      <div className="flex items-center gap-4 p-4">
        {/* Size stats */}
        <div className="flex-1 flex flex-wrap items-center gap-4 sm:gap-6 min-w-0">
          {assembly && counts ? (
            <>
              {/* What the model holds in context on every call: the system
                  prompt and the tools sent in full. Deferred tool definitions
                  go out with every request but stay out of the context until
                  loaded, so they are named below and never added in. */}
              <div>
                <div className="text-2xl font-semibold tabular-nums">{formatBytes(counts.callBytes)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">size in context per call</div>
                <div className="text-[10px] font-mono text-muted-foreground tabular-nums mt-0.5">
                  {formatBytes(counts.systemBytes)} + {formatBytes(counts.eagerTools.bytes)}
                </div>
              </div>
              <div title={CALL_TOKENS_HINT}>
                <div className="text-2xl font-semibold tabular-nums">~{formatCount(counts.callTokens)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">tokens in context per call</div>
                <div className="text-[10px] font-mono text-muted-foreground tabular-nums mt-0.5">
                  ~{formatCount(counts.systemTokens)} + ~{formatCount(counts.eagerTools.tokens)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-xs font-mono text-muted-foreground px-2 py-1 rounded bg-muted truncate max-w-full">
                  {assembly.provider}/{assembly.model}
                </div>
                <div className="text-[10px] text-muted-foreground px-2 mt-1">
                  assembled {formatTimeAgo(assembly.assembledAt)} · new web chat · {assembly.tools.length} tools
                </div>
                {deferred && deferred.count > 0 && (
                  <div className="text-[10px] text-muted-foreground px-2 mt-0.5">
                    not counted: {deferred.count} deferred {deferred.count === 1 ? "tool" : "tools"}{" "}
                    (~{formatCount(deferred.tokens)} tok), loaded only when the agent needs one
                  </div>
                )}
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
                {assembling
                  ? "assembling the prompt..."
                  : assemblyError
                    ? `could not assemble: ${assemblyError}`
                    : "estimates from config"}
              </div>
            </>
          )}
        </div>

        {/* Rebuild: a dry run of the real pipeline. Nothing is sent to the
            model and no chat is created. */}
        <button
          onClick={onRebuild}
          disabled={assembling}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium border border-border text-foreground hover:bg-accent/50 transition-colors disabled:opacity-50"
          title="Assemble the prompt a new web chat would send, without calling the model"
        >
          {assembling ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          {assembling ? "Assembling..." : "Rebuild"}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Collapsible "System prompt" card -- independent from the tools card
// ---------------------------------------------------------------------------

function AssembledSystemPromptCard({
  assembly,
  onCopy,
}: {
  assembly: PromptAssembly;
  onCopy: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);

  // No overflow-hidden on this card: the header rounds its own hover fill.
  // A rounded clip around the expanded prompt (27,000+ px at 100k chars)
  // goes past the GPU texture limit and Chrome paints nothing inside it.
  return (
    <div className="border border-border rounded-xl">
      <button
        onClick={() => setOpen(!open)}
        className={`w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-accent/30 transition-colors ${open ? "rounded-t-xl" : "rounded-xl"}`}
      >
        {open ? (
          <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
        )}
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">System prompt</span>
        <span className="text-[10px] px-2 py-0.5 rounded bg-muted text-muted-foreground tabular-nums">
          {formatBytes(assembly.counts.systemBytes)} · ~{formatCount(assembly.counts.systemTokens)} tok
        </span>
        <div className="flex-1" />
        <span
          role="button"
          tabIndex={0}
          onClick={(e) => { e.stopPropagation(); onCopy(assembly.systemPrompt); }}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.stopPropagation(); onCopy(assembly.systemPrompt); } }}
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          title="Copy system prompt"
        >
          <Copy className="w-3 h-3" />
          Copy
        </span>
      </button>
      {open && (
        <div className="border-t border-border px-4 py-3">
          <div className="isolate text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm [&>*:last-child]:mb-0">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{assembly.systemPrompt}</ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Captured tool schemas -- expandable list under the system prompt
// ---------------------------------------------------------------------------

/** One tool's share, for the row label; the card's totals come from the runtime. */
function estimateSchemaTokens(tool: AssembledTool): number {
  const descLen = tool.description.length;
  const schemaLen = tool.parameters ? JSON.stringify(tool.parameters).length : 0;
  return estimateTokens(descLen + schemaLen);
}

function AssembledToolsSection({
  assembly,
  onCopy,
}: {
  assembly: PromptAssembly;
  onCopy: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const { tools, counts } = assembly;
  const { eagerTools, deferredTools } = counts;
  const deferred = useMemo(() => new Set(assembly.deferredToolNames), [assembly.deferredToolNames]);

  const sorted = useMemo(
    () => [...tools].sort((a, b) => a.name.localeCompare(b.name)),
    [tools],
  );

  return (
    <div className="border border-border rounded-xl">
      <button
        onClick={() => setOpen(!open)}
        className={`w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-accent/30 transition-colors ${open ? "rounded-t-xl" : "rounded-xl"}`}
      >
        {open ? (
          <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
        )}
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Tool prompt</span>
        <span className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-[10px] px-2 py-0.5 rounded bg-muted text-muted-foreground tabular-nums">
            {deferredTools.count > 0 ? `${eagerTools.count} sent in full` : `${eagerTools.count} tools`} ·{" "}
            {formatBytes(eagerTools.bytes)} · ~{formatCount(eagerTools.tokens)} tok
          </span>
          {deferredTools.count > 0 && (
            <span
              className="text-[10px] px-2 py-0.5 rounded bg-muted text-muted-foreground tabular-nums"
              title="Loaded only when the agent needs one, so not counted in context per call"
            >
              {deferredTools.count} deferred · {formatBytes(deferredTools.bytes)} · ~{formatCount(deferredTools.tokens)} tok
            </span>
          )}
        </span>
        <div className="flex-1" />
        <span
          role="button"
          tabIndex={0}
          onClick={(e) => { e.stopPropagation(); onCopy(JSON.stringify(sorted, null, 2)); }}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.stopPropagation(); onCopy(JSON.stringify(sorted, null, 2)); } }}
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          title="Copy all tool schemas as JSON"
        >
          <Copy className="w-3 h-3" />
          Copy
        </span>
      </button>

      {open && (
        <div className="border-t border-border px-3 py-3 space-y-1">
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
                  {deferred.has(tool.name) && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0"
                      title="Loaded only when the agent needs one, so not counted in context per call"
                    >
                      deferred
                    </span>
                  )}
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
                        <pre className="text-xs font-mono whitespace-pre-wrap text-foreground/90">{tool.description}</pre>
                      </div>
                    )}
                    {tool.parameters != null && (
                      <div>
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">Schema</div>
                        <pre className="text-xs font-mono whitespace-pre-wrap text-foreground/90">{JSON.stringify(tool.parameters, null, 2)}</pre>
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
  const { config: loadedConfig, loading: configLoading, refetch: refetchConfig } = usePromptConfig(agentId);

  // Inspect state (for display)
  const { sections: inspectSections, loading: inspectLoading, refetch: refetchInspect } = usePromptInspect(agentId);

  // The real prompt: a dry run of the run pipeline for a new web chat.
  const { assembly, loading: assembling, error: assemblyError, rebuild } = usePromptAssembly(agentId);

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

  const { data: skillContentMap } = useSkillsContent(effectiveForceLoaded, agentId);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [customFilePath, setCustomFilePath] = useState("");
  const [copyFromAgent, setCopyFromAgent] = useState("");

  // Sync draft from loaded config
  useEffect(() => {
    if (loadedConfig) setDraft(structuredClone(loadedConfig));
  }, [loadedConfig]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);

  // Merge inspect sections with draft state so toggles reflect local changes
  // immediately. Only files the runtime lists become switches.
  const bootstrapSections = useMemo(
    () => bootstrapSectionsFor(inspectSections, draft?.bootstrap),
    [inspectSections, draft],
  );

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
      rebuild();
      showToast("Saved");
    } catch (err) {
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
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  };

  const handleCopy = async () => {
    if (!copyFromAgent) return;
    try {
      await copyPromptConfig(gw, copyFromAgent, agentId);
      refetchConfig();
      refetchInspect();
      rebuild();
      showToast(`Copied from ${copyFromAgent}`);
      setCopyFromAgent("");
    } catch (err) {
      showToast(`Error: ${err.message}`);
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

  // Until a dry run answers (or when it cannot), the card falls back to an
  // estimate from the config: the enabled bootstrap files and the skills.
  const estimatedChars = bootstrapSections.filter(s => s.enabled && s.chars > 0).reduce((sum, s) => sum + s.chars, 0);
  const estimatedTokensTotal = bootstrapTokens + skillTokens;

  return (
    <div className="space-y-5 rounded-xl border border-border bg-card p-5">
      {/* Toast */}
      {toast && (
        <div className="fixed top-4 right-4 z-50 bg-foreground text-background px-4 py-2 rounded-lg text-sm shadow-lg">
          {toast}
        </div>
      )}

      {/* Prompt size summary card */}
      <PromptSummaryCard
        assembly={assembly}
        assembling={assembling}
        assemblyError={assemblyError}
        estimatedChars={estimatedChars}
        estimatedTokensTotal={estimatedTokensTotal}
        onRebuild={rebuild}
      />

      {/* The assembled request -- two independent collapsible cards */}
      {assembly && (
        <AssembledSystemPromptCard
          assembly={assembly}
          onCopy={(text) => { navigator.clipboard.writeText(text); showToast("Copied to clipboard"); }}
        />
      )}
      {assembly && assembly.tools.length > 0 && (
        <AssembledToolsSection
          assembly={assembly}
          onCopy={(text) => { navigator.clipboard.writeText(text); showToast("Copied to clipboard"); }}
        />
      )}

      {/* Bootstrap files -- always shown so admins can pick files to include */}
      {draft && bootstrapSections.length > 0 && (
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
              { key: "skillPreload" as const, label: "Skills in Prompt", desc: "Inject force-loaded and hinted skills" },
            ]).map(({ key, label, desc }) => (
              <button
                key={key}
                onClick={() => updateDraft((d) => { d.plugin[key] = !d.plugin[key]; })}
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
      {draft && (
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
