import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Loader2, Plus, ArrowLeft, Sparkles } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { GatewayContext } from "@/gateway/store";
import { agentsMonitor } from "@/monitors/instances";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { toast } from "sonner";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

// ---------------------------------------------------------------------------
// Types (mirrors plugin template-registry.ts)
// ---------------------------------------------------------------------------

interface TemplateSummary {
  id: string;
  name: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  sourceUrl?: string;
  sourceProject?: string;
  credit?: string;
}

// ---------------------------------------------------------------------------
// Embedded fallback templates (shown when server returns none)
// ---------------------------------------------------------------------------

const FALLBACK_TEMPLATES: TemplateSummary[] = [
  { id: "engineering-senior-developer", name: "Senior Developer", domain: "code", description: "Full-stack software engineer. Writes production-grade code, designs systems, reviews pull requests, and debugs complex issues.", emoji: "💻", category: "engineering", source: "bundled" },
  { id: "engineering-frontend-developer", name: "Frontend Developer", domain: "code", description: "Frontend specialist. Builds responsive UIs with React, TypeScript, and modern CSS.", emoji: "💻", category: "engineering", source: "bundled" },
  { id: "engineering-backend-architect", name: "Backend Architect", domain: "code", description: "Designs APIs, database schemas, service boundaries, and infrastructure.", emoji: "💻", category: "engineering", source: "bundled" },
  { id: "engineering-ai-engineer", name: "AI Engineer", domain: "code", description: "Builds intelligent features, integrates LLM APIs, designs data pipelines.", emoji: "💻", category: "engineering", source: "bundled" },
  { id: "engineering-devops-automator", name: "DevOps Automator", domain: "sysadmin", description: "Manages deployments, CI/CD pipelines, monitoring, containers, and cloud infrastructure.", emoji: "💻", category: "engineering", source: "bundled" },
  { id: "design-ui-designer", name: "UI Designer", domain: "creative", description: "Creates component designs, layout systems, colour palettes, and visual hierarchies.", emoji: "🎨", category: "design", source: "bundled" },
  { id: "design-ux-researcher", name: "UX Researcher", domain: "research", description: "Analyses user behaviour, conducts usability testing, creates personas.", emoji: "🎨", category: "design", source: "bundled" },
  { id: "testing-api-tester", name: "API Tester", domain: "code", description: "API testing specialist. Validates endpoints, edge cases, and integration contracts.", emoji: "🧪", category: "testing", source: "bundled" },
  { id: "marketing-content-creator", name: "Content Creator", domain: "writing", description: "Creates blog posts, social media copy, email campaigns, and marketing materials.", emoji: "📣", category: "marketing", source: "bundled" },
  { id: "product-sprint-prioritizer", name: "Sprint Prioritizer", domain: "general", description: "Prioritises backlogs, runs sprint planning, balances debt against features.", emoji: "🎯", category: "product", source: "bundled" },
  { id: "project-manager-senior", name: "Senior Project Manager", domain: "general", description: "Tracks progress, manages timelines, identifies risks, coordinates teams.", emoji: "📋", category: "project-management", source: "bundled" },
  { id: "support-support-responder", name: "Support Responder", domain: "writing", description: "Handles customer support tickets with empathy, clarity, and efficiency.", emoji: "🛟", category: "support", source: "bundled" },
  { id: "data-analytics-reporter", name: "Data Analytics Reporter", domain: "research", description: "Analyses data, produces dashboards, and turns raw data into actionable insights.", emoji: "⚙️", category: "specialized", source: "bundled" },
  { id: "xr-interface-architect", name: "XR Interface Architect", domain: "code", description: "Designs spatial computing interfaces for VR/AR/MR platforms.", emoji: "🥽", category: "spatial-computing", source: "bundled" },
];

// ---------------------------------------------------------------------------
// Category colours
// ---------------------------------------------------------------------------

const CATEGORY_COLOURS: Record<string, string> = {
  engineering: "bg-blue-100 text-blue-700",
  design: "bg-purple-100 text-brand-icon",
  marketing: "bg-amber-100 text-[hsl(var(--status-warn))]",
  research: "bg-emerald-100 text-[hsl(var(--status-done))]",
  writing: "bg-rose-100 text-rose-700",
  product: "bg-teal-100 text-teal-700",
  "project-management": "bg-indigo-100 text-indigo-700",
  custom: "bg-stone-100 text-stone-700",
  general: "bg-stone-100 text-stone-700",
};

function categoryColour(cat: string): string {
  return CATEGORY_COLOURS[cat] ?? CATEGORY_COLOURS.general;
}

function categoryLabel(cat: string): string {
  return cat
    .split("-")
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

// ---------------------------------------------------------------------------
// Modal steps
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Template card (reused in flat list and grouped view)
// ---------------------------------------------------------------------------

function TemplateCard({
  template: t,
  onSelect,
}: {
  template: TemplateSummary;
  onSelect: (t: TemplateSummary) => void;
}) {
  return (
    <button
      onClick={() => onSelect(t)}
      className="flex items-start gap-3 p-3 rounded-lg border border-border hover:border-primary hover:bg-accent/50 transition-colors text-left"
    >
      <div className="w-10 h-10 rounded-lg bg-muted flex items-center justify-center text-lg shrink-0">
        {t.emoji || <Sparkles className="w-5 h-5 text-muted-foreground" />}
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-medium truncate">{t.name}</span>
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${categoryColour(t.category)}`}>
            {t.domain}
          </span>
        </div>
        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{t.description}</p>
      </div>
    </button>
  );
}

type Step = "pick" | "configure";

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function CreateAgentModal({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (agentId: string) => void;
}) {
  const gw = useContext(GatewayContext);
  const { enabled: projectsEnabled, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard("create");

  const [step, setStep] = useState<Step>("pick");
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateSummary | null>(null);
  const [search, setSearch] = useState("");

  // Configure form state
  const [agentId, setAgentId] = useState("");
  const [agentName, setAgentName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);

  // Load templates when modal opens -- merge server results with fallback
  useEffect(() => {
    if (!open) return;
    if (!gw) {
      setTemplates(FALLBACK_TEMPLATES);
      return;
    }
    setLoadingTemplates(true);
    gw.request("agent.templates.list", {})
      .then((res) => {
        if (res.ok && res.payload) {
          const server = (res.payload as { templates?: TemplateSummary[] }).templates;
          if (server && server.length > 0) {
            setTemplates(server);
          } else {
            setTemplates(FALLBACK_TEMPLATES);
          }
        } else {
          setTemplates(FALLBACK_TEMPLATES);
        }
      })
      .catch(() => setTemplates(FALLBACK_TEMPLATES))
      .finally(() => setLoadingTemplates(false));
  }, [open, gw]);

  // Reset when modal closes
  useEffect(() => {
    if (!open) {
      setStep("pick");
      setSelectedTemplate(null);
      setSearch("");
      setAgentId("");
      setAgentName("");
      setDescription("");
      setCreating(false);
    }
  }, [open]);

  // Filter templates by search, then group by category
  const filtered = useMemo(() => {
    if (!search) return templates;
    return templates.filter((t) =>
      fuzzyMatch(search, [t.name, t.description, t.category, t.domain]),
    );
  }, [templates, search]);

  const grouped = useMemo(() => {
    const groups: Record<string, TemplateSummary[]> = {};
    for (const t of filtered) {
      (groups[t.category] ??= []).push(t);
    }
    return groups;
  }, [filtered]);

  const selectTemplate = useCallback((t: TemplateSummary | null) => {
    setSelectedTemplate(t);
    if (t) {
      // Pre-fill form from template
      setAgentName(t.name);
      setAgentId(t.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
      setDescription(t.description);
    } else {
      setAgentName("");
      setAgentId("");
      setDescription("");
    }
    setStep("configure");
  }, []);

  const handleCreate = useCallback(async () => {
    if (!gw || projectGuard.disabled || !agentId.trim() || !agentName.trim()) return;
    const projectId = projectsEnabled ? requireProjectId() : null;
    if (projectsEnabled && !projectId) return;

    setCreating(true);
    try {
      const res = await gw.request("agent.createFromTemplate", {
        templateId: selectedTemplate?.id ?? undefined,
        agentId: agentId.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-"),
        name: agentName.trim(),
        description: description.trim() || undefined,
        projectIds: projectsEnabled ? [projectId] : undefined,
      });

      if (res.ok && res.payload) {
        const payload = res.payload as { created?: boolean; agentId?: string; error?: string; message?: string };
        if (payload.created) {
          toast.success(`Agent "${agentName}" created. Runtime restart required.`);
          await agentsMonitor.refresh();
          onCreated?.(payload.agentId);
          onOpenChange(false);
        } else if (payload.error === "reserved_id") {
          toast.error("'default' is a reserved agent ID.");
        } else {
          // Note: id collisions no longer error here -- createFromTemplate routes
          // through createAgentFromSpec, which suffixes a taken id (-2/-3) and
          // succeeds, so the old "already exists" branch was unreachable.
          toast.error(payload.message ?? "Failed to create agent.");
        }
      } else {
        toast.error(res.error?.message ?? "Failed to create agent.");
      }
    } catch (err) {
      toast.error(err.message ?? "Failed to create agent.");
    } finally {
      setCreating(false);
    }
  }, [gw, projectGuard.disabled, agentId, agentName, description, selectedTemplate, onCreated, onOpenChange, projectsEnabled, requireProjectId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>
            {step === "pick" ? "Create Agent" : (
              <button
                onClick={() => setStep("pick")}
                className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft className="w-4 h-4" />
                <span className="text-lg font-semibold text-foreground">Configure Agent</span>
              </button>
            )}
          </DialogTitle>
          <DialogDescription>
            {step === "pick"
              ? "Choose a template to start from, or create a blank agent."
              : selectedTemplate
              ? `Based on the "${selectedTemplate.name}" template. Customise the details below.`
              : "Fill in the details for your new agent."}
          </DialogDescription>
        </DialogHeader>

        {step === "pick" ? (
          <div className="flex-1 overflow-y-auto space-y-4 min-h-0">
            {/* Search */}
            <input
              type="text"
              placeholder="Search templates..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              autoFocus
            />

            {/* Blank agent option */}
            <button
              onClick={() => selectTemplate(null)}
              className="w-full flex items-center gap-3 p-3 rounded-lg border border-dashed border-border hover:border-primary hover:bg-accent/50 transition-colors text-left"
            >
              <div className="w-10 h-10 rounded-lg bg-muted flex items-center justify-center">
                <Plus className="w-5 h-5 text-muted-foreground" />
              </div>
              <div>
                <div className="text-sm font-medium">Blank Agent</div>
                <div className="text-xs text-muted-foreground">Start from scratch with a custom description</div>
              </div>
            </button>

            {loadingTemplates && templates.length === 0 && (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" />
                Loading templates...
              </div>
            )}

            {/* Flat list (first 10 when no search, or all matches when searching) */}
            {filtered.length > 0 && (
              <div>
                {!search && (
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      Templates
                    </h3>
                    <a
                      href="https://github.com/msitarzewski/agency-agents"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[10px] text-muted-foreground/60 hover:text-muted-foreground transition-colors"
                    >
                      inspired by agency-agents
                    </a>
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {(search ? filtered : filtered.slice(0, 10)).map((t) => (
                    <TemplateCard key={t.id} template={t} onSelect={selectTemplate} />
                  ))}
                </div>
              </div>
            )}

            {/* Grouped section (only when not searching and there are more than 10) */}
            {!search && filtered.length > 10 && (
              <>
                <div className="border-t border-border pt-4">
                  <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">
                    All Templates by Category
                  </h3>
                </div>
                {Object.entries(grouped).map(([category, items]) => (
                  <div key={category}>
                    <h4 className="text-xs font-medium text-muted-foreground mb-2">
                      {categoryLabel(category)}
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {items.map((t) => (
                        <TemplateCard key={t.id} template={t} onSelect={selectTemplate} />
                      ))}
                    </div>
                  </div>
                ))}
              </>
            )}

            {!loadingTemplates && filtered.length === 0 && search && (
              <p className="text-sm text-muted-foreground text-center py-4">
                No templates match &ldquo;{search}&rdquo;
              </p>
            )}
          </div>
        ) : (
          /* Configure step */
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium" htmlFor="agent-name">
                Name
              </label>
              <input
                id="agent-name"
                type="text"
                value={agentName}
                onChange={(e) => {
                  setAgentName(e.target.value);
                  setAgentId(
                    e.target.value
                      .toLowerCase()
                      .replace(/[^a-z0-9]+/g, "-")
                      .replace(/^-|-$/g, ""),
                  );
                }}
                placeholder="e.g. Senior Developer"
                className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                autoFocus
              />
            </div>

            <div>
              <label className="text-sm font-medium" htmlFor="agent-id">
                Agent ID
              </label>
              <input
                id="agent-id"
                type="text"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                placeholder="e.g. senior-developer"
                className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2 text-sm font-mono ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Unique identifier in kebab-case. Used internally for routing and sessions.
              </p>
            </div>

            <div>
              <label className="text-sm font-medium" htmlFor="agent-desc">
                Description
              </label>
              <textarea
                id="agent-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What this agent is good at..."
                rows={3}
                className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring resize-none"
              />
            </div>

            {selectedTemplate && (
              <div className="rounded-xl bg-muted/50 border border-border p-3 space-y-2">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Sparkles className="w-3.5 h-3.5" />
                  Template: <span className="font-medium text-foreground">{selectedTemplate.name}</span>
                  <span className={`px-1.5 py-0.5 rounded-full ${categoryColour(selectedTemplate.category)}`}>
                    {selectedTemplate.domain}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  The agent will be created with pre-configured capabilities, workspace files, and personality from this template.
                </p>
                {(selectedTemplate.credit || selectedTemplate.sourceUrl) && (
                  <div className="border-t border-border/50 pt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground/70">
                    <span>Source:</span>
                    {selectedTemplate.sourceUrl ? (
                      <a
                        href={selectedTemplate.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline underline-offset-2 hover:text-muted-foreground transition-colors"
                      >
                        {selectedTemplate.credit || selectedTemplate.sourceProject || selectedTemplate.sourceUrl}
                      </a>
                    ) : (
                      <span>{selectedTemplate.credit}</span>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setStep("pick")}
                className="px-4 py-2 text-sm rounded-xl border border-border hover:bg-accent transition-colors"
              >
                Back
              </button>
              <ProjectActionGuardTooltip reason={projectGuard.reason}>
                <button
                  onClick={handleCreate}
                  disabled={creating || projectGuard.disabled || !agentId.trim() || !agentName.trim()}
                  className="px-4 py-2 text-sm rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-2"
                >
                  {creating && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                  Create Agent
                </button>
              </ProjectActionGuardTooltip>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
