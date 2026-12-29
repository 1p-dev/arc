import { useState, useMemo, useEffect, useContext, useCallback, useId, useRef } from "react";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  Trash2,
  RotateCcw,
  Copy,
  Save,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { AgentEntry, AgentProfile } from "@/monitors/agents";
import { AgentPicker } from "@/components/AgentPicker";
import { SectionHeader } from "@/components/SectionHeader";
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
  loading: boolean;
  refetch: () => void;
} {
  const gw = useContext(GatewayContext);
  const [sections, setSections] = useState<InspectSection[]>([]);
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
          const payload = res.payload as { sections?: unknown[] };
          setSections((payload.sections as InspectSection[]) ?? []);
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

  return { sections, loading, refetch: doFetch };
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

/** Every card on the tab: the surface tier, no border ring. */
const PROMPT_CARD = "rounded-xl bg-card shadow-surface";

/**
 * A card's header row and the rows of its lists: the click target rounds its
 * own opaque hover fill inside the row, so the card around it never needs
 * `overflow-hidden` (a rounded clip around a tall body paints nothing past
 * the GPU texture limit, router-design).
 */
const ROW_TARGET = "flex items-center rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent";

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

  // Opaque tints, the status hue mixed into the card: no alpha under the tag's words.
  const kindColor =
    section.kind === "bootstrap" ? "bg-muted text-muted-foreground" :
    section.kind === "custom" ? "bg-[color-mix(in_srgb,hsl(var(--status-done))_12%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]" :
    "bg-[color-mix(in_srgb,hsl(var(--status-warn))_12%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]";

  const onToggle = section.kind === "bootstrap" || section.kind === "custom" ? toggleEnabled : undefined;

  // One row of the bootstrap files card, a hairline above every row but the
  // first. A switched-off file is muted, never dimmed with opacity.
  return (
    <div className="border-t border-border first:border-t-0">
      <div className="flex items-center gap-1 px-2 py-1.5">
        {onToggle && (
          <Switch
            className="ml-2 mr-1"
            checked={section.enabled}
            onCheckedChange={(checked) => onToggle(section.name, checked)}
            aria-label={`Include ${section.name}`}
            title={section.enabled ? "Disable" : "Enable"}
          />
        )}
        {/* Expand/collapse */}
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className={cn(ROW_TARGET, "min-w-0 flex-1 gap-3")}
        >
          {open ? (
            <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
          )}
          <span className={cn("text-sm font-medium flex-1", section.enabled ? "text-foreground" : "text-muted-foreground")}>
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
        </button>
        {onRemove && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onRemove}
            className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
            title="Remove custom file"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </Button>
        )}
      </div>
      <ExpandingBody open={open}>
        {section.content != null ? (
          <div className="border-t border-border">
            <div className="px-4 py-3 text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{section.content}</ReactMarkdown>
            </div>
          </div>
        ) : section.chars === -1 ? (
          <div className="border-t border-border px-4 py-3 text-sm text-muted-foreground italic">
            Dynamic content -- injected at runtime based on agent state.
          </div>
        ) : section.chars === 0 ? (
          <div className="border-t border-border px-4 py-3 text-sm text-muted-foreground italic">
            File not found in workspace.
          </div>
        ) : null}
      </ExpandingBody>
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
  const headingId = useId();
  // A group of the Prompt section: an h3 that opens and closes it, its size
  // beside it, the same heading every group on the agent page wears.
  return (
    <section aria-labelledby={headingId}>
      <div className="flex items-center gap-2">
        <h3 id={headingId} className="text-base font-semibold text-foreground">
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="flex items-center gap-1.5 text-left"
          >
            {open ? (
              <ChevronDown className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            )}
            {title}
          </button>
        </h3>
        {badge}
        {action}
      </div>
      <ExpandingBody open={open} className="space-y-2 pt-3">
        {children}
      </ExpandingBody>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Prompt summary card (top of page)
// ---------------------------------------------------------------------------

import { RefreshCw } from "lucide-react";

// The figures are a dry run of a new chat's first call, so they cannot show
// how a chat grows: every later call carries the conversation so far as well
// (test arc 7, dev host, 2026-11-11: one chat's calls went from about 20k
// tokens to 165k while this tab read 22k at the start and at the end).
const CALL_TOKENS_HINT =
  "Estimate of a new chat's first call: the system prompt and the tools sent in full, and it runs high. Every later call also carries the conversation so far, so a chat's own figure is on its replies.";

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
    <div className={PROMPT_CARD}>
      <div className="flex items-center gap-4 p-4">
        {/* Size stats */}
        <div className="flex-1 flex flex-wrap items-center gap-4 sm:gap-6 min-w-0">
          {assembly && counts ? (
            <>
              {/* What the model holds in context on every call: the system
                  prompt and the tools sent in full. Deferred tool definitions
                  go out with every request but stay out of the context until
                  loaded, so they are named below and never added in. */}
              <div title={CALL_TOKENS_HINT}>
                <div className="text-2xl font-semibold tabular-nums">{formatBytes(counts.callBytes)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">size of a first call</div>
                <div className="text-[10px] font-mono text-muted-foreground tabular-nums mt-0.5">
                  {formatBytes(counts.systemBytes)} + {formatBytes(counts.eagerTools.bytes)}
                </div>
              </div>
              <div title={CALL_TOKENS_HINT}>
                <div className="text-2xl font-semibold tabular-nums">~{formatCount(counts.callTokens)}</div>
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">tokens on a first call</div>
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
        <Button
          variant="outline"
          size="sm"
          onClick={onRebuild}
          disabled={assembling}
          className="h-8 shrink-0 text-xs"
          title="Assemble the prompt a new web chat would send, without calling the model"
        >
          {assembling ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          {assembling ? "Assembling..." : "Rebuild"}
        </Button>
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
    <div className={PROMPT_CARD}>
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className={cn(ROW_TARGET, "min-w-0 flex-1 gap-2")}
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
        </button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onCopy(assembly.systemPrompt)}
          className="h-8 shrink-0 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
          title="Copy system prompt"
        >
          <Copy className="w-3 h-3" />
          Copy
        </Button>
      </div>
      <ExpandingBody open={open}>
        <div className="border-t border-border px-4 py-3">
          <div className="isolate text-sm prose prose-sm dark:prose-invert max-w-none prose-headings:text-sm prose-headings:font-semibold prose-p:text-sm prose-li:text-sm [&>*:last-child]:mb-0">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{assembly.systemPrompt}</ReactMarkdown>
          </div>
        </div>
      </ExpandingBody>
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

/** One captured tool. A part of its own, and so is its schema: neither is worked out while it is closed. */
function AssembledToolRow({
  tool,
  deferred,
  open,
  onToggle,
}: {
  tool: AssembledTool;
  deferred: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="border-t border-border py-0.5 first:border-t-0">
      <button type="button" onClick={onToggle} aria-expanded={open} className={cn(ROW_TARGET, "w-full gap-2")}>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
        )}
        <span className="text-sm font-mono text-foreground">{tool.name}</span>
        {deferred && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0"
            title="Loaded only when the agent needs one, so not counted in a call's context"
          >
            deferred
          </span>
        )}
        <span className="flex-1 truncate text-xs text-muted-foreground">
          {tool.description.split("\n")[0]}
        </span>
        <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
          ~{formatCount(estimateSchemaTokens(tool))} tok
        </span>
      </button>
      <ExpandingBody open={open}>
        <AssembledToolSchema tool={tool} />
      </ExpandingBody>
    </div>
  );
}

function AssembledToolSchema({ tool }: { tool: AssembledTool }) {
  return (
    <div className="mx-2 mb-1.5 mt-0.5 space-y-2 rounded-lg bg-sidebar px-3 py-2">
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
  );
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
    <div className={PROMPT_CARD}>
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className={cn(ROW_TARGET, "min-w-0 flex-1 gap-2")}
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
                title="Loaded only when the agent needs one, so not counted in a call's context"
              >
                {deferredTools.count} deferred · {formatBytes(deferredTools.bytes)} · ~{formatCount(deferredTools.tokens)} tok
              </span>
            )}
          </span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onCopy(JSON.stringify(sorted, null, 2))}
          className="h-8 shrink-0 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
          title="Copy all tool schemas as JSON"
        >
          <Copy className="w-3 h-3" />
          Copy
        </Button>
      </div>

      {/* One list in the card, a hairline between the tools; nothing clips it. */}
      <ExpandingBody open={open}>
        <div className="border-t border-border px-2 py-1.5">
          {sorted.map((tool) => (
            <AssembledToolRow
              key={tool.name}
              tool={tool}
              deferred={deferred.has(tool.name)}
              open={expandedTool === tool.name}
              onToggle={() => setExpandedTool((current) => (current === tool.name ? null : tool.name))}
            />
          ))}
        </div>
      </ExpandingBody>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface PromptTabProps {
  agentId: string;
  profile?: AgentProfile;
  /** The roster, for "Copy from an agent". */
  agents: AgentEntry[];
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
  const [customFilePath, setCustomFilePath] = useState("");
  const pluginSwitchId = useId();
  const [copyFromAgent, setCopyFromAgent] = useState("");

  // Sync draft from loaded config
  useEffect(() => {
    if (loadedConfig) setDraft(structuredClone(loadedConfig));
  }, [loadedConfig]);

  // The house toasts (sonner), not a box of the tab's own over the corner.
  const showToast = useCallback((msg: string) => { toast.success(msg); }, []);
  const showError = useCallback((msg: string) => { toast.error(msg); }, []);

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
      showError(`Error: ${err.message}`);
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
      showError(`Error: ${err.message}`);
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
      showError(`Error: ${err.message}`);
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

  // A stack of surface cards on the page, never cards nested in a card. No
  // card here clips: the open prompt and files run as tall as they are.
  return (
    <section aria-labelledby="agent-prompt-heading" data-testid="agent-prompt" className="space-y-5">
      <SectionHeader
        headingId="agent-prompt-heading"
        title="Prompt"
        count={assembly ? `~${formatCount(assembly.counts.callTokens)} tokens on a first call` : undefined}
        description="What a new web chat with this agent sends its model on its first call: the system prompt, its tools and the files it includes. Later calls carry the conversation too, so a chat grows past this. Rebuild assembles it again without calling the model."
      />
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
          <span className="text-sm tabular-nums text-muted-foreground">
            ~{formatCount(bootstrapTokens)} tokens
          </span>
        }>
          <div className={PROMPT_CARD}>
            {bootstrapSections.map((section) => (
              <ToggleableFileSection
                key={section.name}
                section={section}
                toggleEnabled={toggleBootstrapFile}
                onRemove={section.kind === "custom" ? () => removeCustomFileByPath(section.name) : undefined}
              />
            ))}
          </div>
        </Section>
      )}

      {/* Add custom file */}
      {draft && (
        <div className="flex items-center gap-2">
          <Input
            type="text"
            value={customFilePath}
            onChange={(e) => setCustomFilePath(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addCustomFile()}
            placeholder="Add custom file path..."
            className="h-8 flex-1 rounded-lg text-xs md:text-xs"
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={addCustomFile}
            disabled={!customFilePath.trim()}
            className="h-8 gap-1.5 text-xs"
          >
            <Plus className="w-4 h-4" />
            Add
          </Button>
        </div>
      )}

      {/* Plugin context */}
      {draft && (
        <Section title="Plugin context">
          <div className={PROMPT_CARD}>
            {([
              { key: "jobContext" as const, label: "Job Context", desc: "Inject job/task context" },
              { key: "skillPreload" as const, label: "Skills in Prompt", desc: "Inject force-loaded and hinted skills" },
            ]).map(({ key, label, desc }) => (
              <div
                key={key}
                className="flex items-center justify-between gap-4 border-t border-border px-4 py-3 first:border-t-0"
              >
                <label htmlFor={`${pluginSwitchId}-${key}`} className="min-w-0 flex-1 cursor-pointer">
                  <span className="block text-sm text-foreground">{label}</span>
                  <span className="block text-xs text-muted-foreground">{desc}</span>
                </label>
                <Switch
                  id={`${pluginSwitchId}-${key}`}
                  checked={draft.plugin[key]}
                  onCheckedChange={() => updateDraft((d) => { d.plugin[key] = !d.plugin[key]; })}
                />
              </div>
            ))}
          </div>
        </Section>
      )}

      {/* Skills summary (read-only -- manage via Skills tab) */}
      {draft && (
        <Section title="Skills" badge={
          <span className="text-sm tabular-nums text-muted-foreground">
            ~{formatCount(skillTokens)} tokens
          </span>
        }>
          <div className="text-xs text-muted-foreground space-y-1">
            <p>{effectiveForceLoaded.length} force-loaded, {effectiveHinted.length} hinted, {allSkillNames.length - effectiveForceLoaded.length - effectiveHinted.length} discoverable</p>
            <p>Manage skills in the <span className="font-medium text-foreground">Skills</span> tab.</p>
          </div>
        </Section>
      )}

      {/* Save / Reset / Copy actions */}
      <div className="flex flex-wrap items-center gap-2 pt-4 border-t border-border">
        <Button
          size="sm"
          onClick={handleSave}
          disabled={!hasChanges || saving}
          className="h-8 text-xs"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Save
        </Button>

        <Button
          variant="ghost"
          size="sm"
          onClick={handleReset}
          className="h-8 text-xs text-muted-foreground hover:text-foreground"
        >
          <RotateCcw className="w-4 h-4" />
          Reset
        </Button>

        <div className="flex-1 min-w-0" />

        {/* The shared agent picker, never a plain select, for an agent choice (ui-design). */}
        <AgentPicker
          agents={agents}
          value={copyFromAgent || undefined}
          onChange={setCopyFromAgent}
          excludeIds={[agentId]}
          placeholder="Copy from an agent"
          triggerClassName="w-56 sm:w-56"
        />
        <Button
          variant="ghost"
          size="sm"
          onClick={handleCopy}
          disabled={!copyFromAgent}
          className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <Copy className="w-4 h-4" />
          Copy
        </Button>
      </div>
    </section>
  );
}
