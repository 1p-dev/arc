import { useState, useContext, useCallback, useEffect } from "react";
import {
  FileText,
  Plus,
  Trash2,
  RotateCcw,
  Copy,
  Save,
  Eye,
  ToggleLeft,
  ToggleRight,
  Loader2,
  X,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import {
  type PromptConfig,
  type PromptPreviewSection,
  usePromptConfig,
  usePromptPreview,
  savePromptConfig,
  copyPromptConfig,
  getPromptConfigDefaults,
} from "@/monitors/hooks";

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}

function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

// ---------------------------------------------------------------------------
// Toggle component
// ---------------------------------------------------------------------------

function Toggle({
  enabled,
  onChange,
  label,
  subtitle,
}: {
  enabled: boolean;
  onChange: (v: boolean) => void;
  label: string;
  subtitle?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!enabled)}
      className="w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-accent/50 transition-colors rounded-lg"
    >
      {enabled ? (
        <ToggleRight className="w-5 h-5 text-primary shrink-0" />
      ) : (
        <ToggleLeft className="w-5 h-5 text-muted-foreground shrink-0" />
      )}
      <div className="flex-1 min-w-0">
        <span className={`text-sm ${enabled ? "text-foreground" : "text-muted-foreground"}`}>
          {label}
        </span>
        {subtitle && (
          <span className="block text-xs text-muted-foreground">{subtitle}</span>
        )}
      </div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Section wrapper
// ---------------------------------------------------------------------------

function Section({
  title,
  children,
  defaultOpen = true,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border border-border rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-accent/50 transition-colors"
      >
        {open ? (
          <ChevronDown className="w-4 h-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="w-4 h-4 text-muted-foreground" />
        )}
        <span className="text-sm font-semibold text-foreground">{title}</span>
      </button>
      {open && <div className="px-4 pb-4">{children}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview panel
// ---------------------------------------------------------------------------

function PreviewPanel({ sections }: { sections: PromptPreviewSection[] }) {
  const totalChars = sections
    .filter((s) => s.enabled && s.chars > 0)
    .reduce((sum, s) => sum + s.chars, 0);
  const totalTokens = estimateTokens(totalChars);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground px-1">
        <span>Prompt breakdown</span>
        <span className="font-mono tabular-nums">
          ~{formatCount(totalTokens)} tokens ({formatCount(totalChars)} chars)
        </span>
      </div>
      <div className="space-y-1">
        {sections.map((s, i) => (
          <div
            key={`${s.name}-${i}`}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm ${
              s.enabled ? "text-foreground" : "text-muted-foreground line-through"
            }`}
          >
            <FileText className="w-3.5 h-3.5 shrink-0" />
            <span className="flex-1 truncate">{s.name}</span>
            {s.chars > 0 ? (
              <span className="text-xs font-mono tabular-nums text-muted-foreground">
                ~{formatCount(estimateTokens(s.chars))}t
              </span>
            ) : s.chars === -1 && s.enabled ? (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                dynamic
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

const BASE_PROMPT_MODES = [
  { value: "full", label: "Full", desc: "Standard OpenClaw system prompt" },
  { value: "minimal", label: "Minimal", desc: "Bare minimum prompt" },
  { value: "none", label: "None", desc: "No system prompt (passthrough)" },
  { value: "custom", label: "Custom", desc: "Your own system prompt" },
] as const;

// Bootstrap files list is now fetched from the backend (availableFiles),
// which only returns files that actually exist in the agent's workspace.

export function PromptConfigEditor({
  agentId,
  agents,
}: {
  agentId: string;
  agents: Array<{ id: string; name?: string }>;
}) {
  const gw = useContext(GatewayContext);
  const { config: loadedConfig, isDefault, availableFiles, loading, refetch } = usePromptConfig(agentId);
  const { sections: previewSections, loading: previewLoading, refetch: refetchPreview } = usePromptPreview(agentId);

  // Local draft state
  const [draft, setDraft] = useState<PromptConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [customFilePath, setCustomFilePath] = useState("");
  const [copyFromAgent, setCopyFromAgent] = useState("");

  // Sync draft from loaded config
  useEffect(() => {
    if (loadedConfig) {
      setDraft(structuredClone(loadedConfig));
    }
  }, [loadedConfig]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);

  if (loading || !draft) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const hasChanges = JSON.stringify(draft) !== JSON.stringify(loadedConfig);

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
      refetch();
      refetchPreview();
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
      refetch();
      refetchPreview();
      showToast(`Copied from ${copyFromAgent}`);
      setCopyFromAgent("");
    } catch (err: any) {
      showToast(`Error: ${err.message}`);
    }
  };

  const addCustomFile = () => {
    const trimmed = customFilePath.trim();
    if (!trimmed) return;
    if (draft.bootstrap.custom.some((c) => c.path === trimmed)) return;
    updateDraft((d) => {
      d.bootstrap.custom.push({ path: trimmed, enabled: true });
    });
    setCustomFilePath("");
  };

  const removeCustomFile = (index: number) => {
    updateDraft((d) => {
      d.bootstrap.custom.splice(index, 1);
    });
  };

  return (
    <div className="space-y-4 max-w-2xl">
      {/* Toast */}
      {toast && (
        <div className="fixed top-4 right-4 z-50 bg-foreground text-background px-4 py-2 rounded-lg text-sm shadow-lg">
          {toast}
        </div>
      )}

      {/* Status bar */}
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {isDefault && (
          <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400">
            using defaults
          </span>
        )}
        {hasChanges && (
          <span className="px-2 py-0.5 rounded bg-primary/10 text-primary">
            unsaved changes
          </span>
        )}
      </div>

      {/* 1. Base System Prompt */}
      <Section title="Base System Prompt">
        <div className="space-y-2">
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
                <div className="font-medium">{mode.label}</div>
                <div className="text-xs">{mode.desc}</div>
              </button>
            ))}
          </div>
          {draft.basePrompt.mode === "custom" && (
            <textarea
              value={draft.basePrompt.customText ?? ""}
              onChange={(e) => updateDraft((d) => { d.basePrompt.customText = e.target.value; })}
              placeholder="Enter custom system prompt..."
              className="w-full h-32 px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y font-mono"
            />
          )}
        </div>
      </Section>

      {/* 2. Bootstrap Files */}
      <Section title="Bootstrap Files">
        <div className="space-y-0.5">
          {availableFiles.map((filename) => (
            <Toggle
              key={filename}
              enabled={draft.bootstrap.standard[filename] !== false}
              onChange={(v) => updateDraft((d) => { d.bootstrap.standard[filename] = v; })}
              label={filename}
            />
          ))}
        </div>
      </Section>

      {/* 3. Custom Files */}
      <Section title="Custom Files">
        <div className="space-y-2">
          {draft.bootstrap.custom.map((custom, i) => (
            <div key={i} className="flex items-center gap-2">
              <Toggle
                enabled={custom.enabled}
                onChange={(v) => updateDraft((d) => { d.bootstrap.custom[i].enabled = v; })}
                label={custom.path}
              />
              <button
                onClick={() => removeCustomFile(i)}
                className="p-1.5 text-muted-foreground hover:text-destructive transition-colors shrink-0"
                title="Remove"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={customFilePath}
              onChange={(e) => setCustomFilePath(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addCustomFile()}
              placeholder="path/to/file.md"
              className="flex-1 px-3 py-1.5 text-sm rounded-lg border border-border bg-background text-foreground"
            />
            <button
              onClick={addCustomFile}
              disabled={!customFilePath.trim()}
              className="p-1.5 text-muted-foreground hover:text-primary transition-colors disabled:opacity-30"
              title="Add file"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        </div>
      </Section>

      {/* 4. Plugin Context */}
      <Section title="Plugin Context">
        <div className="space-y-0.5">
          <Toggle
            enabled={draft.plugin.jobContext}
            onChange={(v) => updateDraft((d) => { d.plugin.jobContext = v; })}
            label="Job Context"
            subtitle="Inject job/task context for orchestration"
          />
          <Toggle
            enabled={draft.plugin.skillPreload}
            onChange={(v) => updateDraft((d) => { d.plugin.skillPreload = v; })}
            label="Skill Preloading"
            subtitle="Inject skill read directives on first turn"
          />
        </div>
      </Section>

      {/* 5. Custom Text */}
      <Section title="Custom Text" defaultOpen={!!(draft.plugin.prependText || draft.plugin.appendText)}>
        <div className="space-y-3">
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">Prepend to system prompt</label>
            <textarea
              value={draft.plugin.prependText ?? ""}
              onChange={(e) => updateDraft((d) => { d.plugin.prependText = e.target.value || undefined; })}
              placeholder="Text injected before other plugin context..."
              className="w-full h-20 px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y font-mono"
            />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">Append to system prompt</label>
            <textarea
              value={draft.plugin.appendText ?? ""}
              onChange={(e) => updateDraft((d) => { d.plugin.appendText = e.target.value || undefined; })}
              placeholder="Text injected after other plugin context..."
              className="w-full h-20 px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y font-mono"
            />
          </div>
        </div>
      </Section>

      {/* 6. Preview */}
      <Section title="Preview" defaultOpen={false}>
        <div className="space-y-2">
          <button
            onClick={() => { setShowPreview(!showPreview); if (!showPreview) refetchPreview(); }}
            className="flex items-center gap-2 text-sm text-primary hover:underline"
          >
            <Eye className="w-4 h-4" />
            {showPreview ? "Hide preview" : "Show prompt breakdown"}
          </button>
          {showPreview && (
            previewLoading ? (
              <div className="flex items-center gap-2 py-4 text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span className="text-sm">Loading preview...</span>
              </div>
            ) : (
              <PreviewPanel sections={previewSections} />
            )
          )}
        </div>
      </Section>

      {/* 7. Actions */}
      <div className="flex flex-wrap items-center gap-2 pt-2">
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
              <option key={a.id} value={a.id}>
                {a.name ?? a.id}
              </option>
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
