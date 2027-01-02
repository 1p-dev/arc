import { useContext, useEffect, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { Loader2, Download, Sparkles, ChevronLeft, ChevronRight } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import PageShell from "@/components/PageShell";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { GatewayContext } from "@/gateway/store";
import { useSkillsMonitor, installSkillDep } from "@/monitors/hooks";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { skillCategory, type SkillCategory, type SkillEntry } from "@/monitors/skills";
import SkillPreviewModal from "@/components/skills/SkillPreviewModal";

/**
 * Where a skill came from, in words that say it. "Workspace" and "Installed"
 * were the store's names for these and told the reader nothing: installed
 * where, and whose workspace? Each label now answers that on its own.
 */
export function sourceLabel(skill: SkillEntry): string {
  if (skill.source.includes("workspace")) return "One agent's own";
  if (skill.source.includes("managed")) return "Added here";
  if (skill.bundled) return "Built-in";
  return skill.source;
}

function isReady(skill: SkillEntry): boolean {
  return (
    skill.eligible &&
    !skill.disabled &&
    !skill.blockedByAllowlist &&
    skill.missing.bins.length === 0 &&
    skill.missing.env.length === 0
  );
}

/** Workspace first, then managed/installed, then bundled. Stable within each group. */
function sortOrder(skill: SkillEntry): number {
  if (skill.source.includes("workspace")) return 0;
  if (skill.source.includes("managed")) return 1;
  return 2;
}

const PAGE_SIZE = 50;

// Two category toggles. Each switch shows/hides one bucket; both on = everything.
const CATEGORIES: SkillCategory[] = ["system", "custom"];
const CATEGORY_LABEL: Record<SkillCategory, string> = {
  system: "System",
  custom: "Custom",
};
const CATEGORY_DESCRIPTION: Record<SkillCategory, string> = {
  system: "Built-in platform skills shipped with Arc.",
  custom: "Skills you've added or built yourself.",
};

function SkillRow({ skill, onOpen }: { skill: SkillEntry; onOpen: (s: SkillEntry) => void }) {
  const gw = useContext(GatewayContext);
  const ready = isReady(skill);
  const missingProviders = skill.missing.providers ?? [];
  const hasMissing =
    skill.missing.bins.length > 0 || skill.missing.env.length > 0 || missingProviders.length > 0;
  const [installBusy, setInstallBusy] = useState<string | null>(null);

  const handleInstall = (spec: { id: string; label: string }, e: React.MouseEvent) => {
    e.stopPropagation();
    if (installBusy) return;
    setInstallBusy(spec.id);
    installSkillDep(gw, skill.name, spec.id)
      .then((result) => {
        if (result.stillMissing) {
          toast.warning(`${skill.name}: command succeeded but dependencies still missing`, {
            description: result.stderr || "The runtime may need a restart to pick up PATH changes.",
          });
        } else {
          toast.success(`${skill.name}: ${result.message}`);
        }
      })
      .catch((err) => toast.error(`${skill.name}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setInstallBusy(null));
  };

  return (
    <button
      onClick={() => onOpen(skill)}
      className="flex items-center justify-between w-full px-5 py-4 text-left hover:bg-muted/30 transition-colors cursor-pointer"
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          {skill.emoji && <span className="text-sm">{skill.emoji}</span>}
          <span className="text-sm font-medium text-card-foreground truncate">
            {skill.name}
          </span>
          <span
            className={`text-xs px-1.5 py-0.5 rounded font-medium shrink-0 ${
              skill.disabled
                ? "bg-muted text-muted-foreground"
                : ready
                  ? "bg-success/10 text-success"
                  : "bg-warning/10 text-warning"
            }`}
          >
            {skill.disabled ? "Disabled" : ready ? "Active" : "Missing deps"}
          </span>
        </div>
        <p className="text-sm text-muted-foreground mt-0.5 truncate">
          {skill.description}
        </p>
        {hasMissing && (
          <p className="text-xs text-muted-foreground mt-1">
            Missing:{" "}
            {[
              ...skill.missing.bins,
              ...skill.missing.env,
              ...missingProviders.map((provider) => `${provider} (connect on Accounts)`),
            ].map((m) => (
              <code
                key={m}
                className="text-xs bg-warning/10 text-warning px-1 py-0.5 rounded mr-1"
              >
                {m}
              </code>
            ))}
          </p>
        )}
      </div>
      <div className="flex items-center gap-3 shrink-0 ml-4">
        {/* Inline install buttons for missing dependencies */}
        {skill.install.length > 0 && hasMissing && (
          <div className="flex flex-wrap gap-2 justify-end" onClick={(e) => e.stopPropagation()}>
            {skill.install.map((spec) => (
              <Button
                key={spec.id}
                variant="outline"
                size="sm"
                disabled={installBusy !== null}
                onClick={(e) => handleInstall(spec, e)}
              >
                {installBusy === spec.id ? (
                  <Loader2 className="w-3 h-3 animate-spin mr-1.5" />
                ) : (
                  <Download className="w-3 h-3 mr-1.5" />
                )}
                {spec.label}
              </Button>
            ))}
          </div>
        )}
        <span className="text-xs text-muted-foreground w-28 shrink-0 text-right">
          {sourceLabel(skill)}
        </span>
      </div>
    </button>
  );
}

const SKILLS_ASSIST_DEF = defineAssist({
  id: "skills",
  title: "Skills",
  coverage: {
    level: "partial",
    notes:
      "Searching, explaining, and routing skill work are supported; there is no enable control on the page; " +
      "skills are added, changed and removed through the assistant or a project's Skills tab.",
  },
  summary:
    "The Skills page: the catalogue of skills -- the know-how an agent can pick up for a kind of work. " +
    "Browse by category, search and preview; install a missing dependency. The assistant can find and explain skills " +
    "and take on skill work (writing, importing, configuring) through its skill tools.",
  skills: ["ui-skills"],
  panel: {
    autoOpen: true,
    title: "Skills",
    placeholder: "Ask about skills…",
    greeting: "I can find a skill for what you need, explain one, or build a new one.",
  },
  prompts: [
    {
      id: "find-skill",
      label: "Is there a skill for…?",
      mode: "draft",
      prompt: "Is there a skill for: ",
    },
    {
      id: "explain-skills",
      label: "What can my agents do?",
      prompt:
        "Give me a sense of what my agents can do -- the main skills they have and what each is for.",
    },
  ],
});

export default function Skills() {
  useAssistDefinition(SKILLS_ASSIST_DEF, "page");
  const { data, loading, error } = useSkillsMonitor();
  const skills = data?.skills ?? [];
  const workspaceDir = data?.workspaceDir ?? "";
  const { query } = useHeaderSearch();
  const [show, setShow] = useState<Record<SkillCategory, boolean>>({ system: true, custom: true });
  const [preview, setPreview] = useState<SkillEntry | null>(null);
  const [page, setPage] = useState(0);

  // Reset to the first page whenever the filter set changes.
  useEffect(() => {
    setPage(0);
  }, [show.system, show.custom, query]);

  // Disabled skills are hidden everywhere.
  const visibleSkills = skills.filter((s) => !s.disabled);

  // Per-category counts across the full list (ignoring search), for the toggles.
  const counts = visibleSkills.reduce(
    (acc, s) => {
      acc[skillCategory(s)] += 1;
      return acc;
    },
    { system: 0, custom: 0 } as Record<SkillCategory, number>,
  );

  const filtered = visibleSkills
    .filter((s) => show[skillCategory(s)])
    .filter((s) => (query ? fuzzyMatch(query, [s.name, s.description]) : true))
    .sort((a, b) => sortOrder(a) - sortOrder(b) || a.name.localeCompare(b.name));

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  return (
    <PageShell>
      <div className="space-y-6">
        <PageHeader
          icon={Sparkles}
          title="Skills"
          titleAction={(
            <AssistExplainButton
              prompt="Explain skills: what a skill gives an agent, how a loaded skill changes what an agent can do, and where installed skills come from."
              title="Help with skills"
            />
          )}
          description="Browse built-in and shared skills. Skills owned by the current project are managed on the project's page, under Resources > Skills."
        />

        {/* Category toggles */}
        <div className="flex flex-col gap-2.5">
          {CATEGORIES.map((c) => (
            <div key={c} className="flex items-center gap-2.5">
              <Switch
                id={`cat-${c}`}
                checked={show[c]}
                onCheckedChange={(v) => setShow((s) => ({ ...s, [c]: v }))}
              />
              <Label htmlFor={`cat-${c}`} className="cursor-pointer flex items-baseline gap-1.5">
                <span className="text-sm font-medium text-foreground">{CATEGORY_LABEL[c]}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{counts[c]}</span>
                <span className="text-xs text-muted-foreground font-normal">— {CATEGORY_DESCRIPTION[c]}</span>
              </Label>
            </div>
          ))}
        </div>

        {loading && skills.length === 0 && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading skills...
          </div>
        )}

        {error && skills.length === 0 && (
          <div className="text-sm text-destructive py-8 text-center">
            Failed to load skills: {error}
          </div>
        )}

        {!loading && !error && filtered.length === 0 && skills.length > 0 && (
          <EmptyState
            icon={Sparkles}
            title={query ? "No skills match" : "No skills to show"}
            description={
              query
                ? `Nothing matched "${query}". Try a different search term.`
                : "Turn on a category above to see skills."
            }
          />
        )}

        {filtered.length > 0 && (
          <div className="bg-card rounded-lg divide-y divide-border shadow-surface overflow-hidden">
            {pageItems.map((skill) => (
              <SkillRow key={skill.skillKey} skill={skill} onOpen={setPreview} />
            ))}
          </div>
        )}

        {filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>
              {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, filtered.length)} of{" "}
              {filtered.length}
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={safePage === 0}
                className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
              >
                <ChevronLeft className="w-4 h-4" /> Prev
              </button>
              <span className="px-2 tabular-nums">
                {safePage + 1} / {pageCount}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                disabled={safePage >= pageCount - 1}
                className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
              >
                Next <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      <SkillPreviewModal
        skill={preview}
        scope={{ kind: "workspace", workspaceDir }}
        onClose={() => setPreview(null)}
      />
    </PageShell>
  );
}
