import { useContext, useState } from "react";
import { Loader2, ChevronDown, Download, Sparkles } from "lucide-react";
import PageShell from "@/components/PageShell";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { toast } from "sonner";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { GatewayContext } from "@/gateway/store";
import { useSkillsMonitor, updateSkill, installSkillDep } from "@/monitors/hooks";
import type { SkillEntry } from "@/monitors/skills";

function sourceLabel(skill: SkillEntry): string {
  if (skill.source.includes("workspace")) return "Workspace";
  if (skill.source.includes("managed")) return "Installed";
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

function SkillRow({ skill }: { skill: SkillEntry }) {
  const gw = useContext(GatewayContext);
  const ready = isReady(skill);
  const hasMissing =
    skill.missing.bins.length > 0 || skill.missing.env.length > 0;
  const [busy, setBusy] = useState(false);
  const [installBusy, setInstallBusy] = useState<string | null>(null);

  const handleToggle = () => {
    if (busy) return;
    setBusy(true);
    const willEnable = skill.disabled;
    updateSkill(gw, skill.skillKey, { enabled: willEnable })
      .then(() => toast.success(`${skill.name} ${willEnable ? "enabled" : "disabled"}`))
      .catch((err) => toast.error(`${skill.name}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setBusy(false));
  };

  const handleInstall = (spec: { id: string; label: string }, e: React.MouseEvent) => {
    e.stopPropagation();
    if (installBusy) return;
    setInstallBusy(spec.id);
    installSkillDep(gw, skill.name, spec.id)
      .then((result) => {
        if (result.stillMissing) {
          toast.warning(`${skill.name}: command succeeded but dependencies still missing`, {
            description: result.stderr || "The gateway may need a restart to pick up PATH changes.",
          });
        } else {
          toast.success(`${skill.name}: ${result.message}`);
        }
      })
      .catch((err) => toast.error(`${skill.name}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setInstallBusy(null));
  };

  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <button className="flex items-center justify-between w-full px-5 py-4 text-left hover:bg-muted/30 transition-colors cursor-pointer">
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
                {skill.disabled
                  ? "Disabled"
                  : ready
                    ? "Active"
                    : "Missing deps"}
              </span>
            </div>
            <p className="text-sm text-muted-foreground mt-0.5 truncate">
              {skill.description}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0 ml-4">
            <span className="text-xs text-muted-foreground w-20 text-right">
              {sourceLabel(skill)}
            </span>
            <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform [[data-state=open]>&]:rotate-180" />
          </div>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="px-5 pb-4 space-y-3 text-sm text-muted-foreground border-t border-border/50 mx-5 pt-3">
          <p>{skill.description}</p>

          {/* Enable/disable toggle */}
          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <Switch
              checked={!skill.disabled}
              onCheckedChange={handleToggle}
              disabled={busy}
            />
            <span className="text-sm">
              {skill.disabled ? "Disabled" : "Enabled"}
            </span>
            {busy && <Loader2 className="w-3 h-3 animate-spin" />}
          </div>

          {skill.homepage && (
            <p>
              Homepage:{" "}
              <a
                href={skill.homepage}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
                onClick={(e) => e.stopPropagation()}
              >
                {skill.homepage}
              </a>
            </p>
          )}
          {skill.primaryEnv && (
            <p>
              API key: <code className="text-xs bg-muted px-1 py-0.5 rounded">{skill.primaryEnv}</code>
            </p>
          )}
          {skill.requirements.bins.length > 0 && (
            <p>
              Requires:{" "}
              {skill.requirements.bins.map((b) => (
                <code
                  key={b}
                  className={`text-xs px-1 py-0.5 rounded mr-1 ${
                    skill.missing.bins.includes(b)
                      ? "bg-warning/10 text-warning"
                      : "bg-muted"
                  }`}
                >
                  {b}
                </code>
              ))}
            </p>
          )}
          {hasMissing && (
            <p>
              Missing:{" "}
              {[...skill.missing.bins, ...skill.missing.env].map((m) => (
                <code
                  key={m}
                  className="text-xs bg-warning/10 text-warning px-1 py-0.5 rounded mr-1"
                >
                  {m}
                </code>
              ))}
            </p>
          )}

          {/* Install buttons for missing dependencies */}
          {skill.install.length > 0 && hasMissing && (
            <div className="flex flex-wrap gap-2 pt-1">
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
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export default function Skills() {
  const { data, loading, error } = useSkillsMonitor();
  const skills = data?.skills ?? [];
  const { query } = useHeaderSearch();
  const [showBundled, setShowBundled] = useState(false);
  const [showUninstalled, setShowUninstalled] = useState(false);

  const filtered = skills
    .filter((s) => {
      if (!showBundled && s.bundled) return false;
      if (!showUninstalled && (s.missing.bins.length > 0 || s.missing.env.length > 0)) return false;
      if (query) {
        return fuzzyMatch(query, [s.name, s.description]);
      }
      return true;
    })
    .sort((a, b) => sortOrder(a) - sortOrder(b) || a.name.localeCompare(b.name));

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">
      {/* Page header */}
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
          <Sparkles className="w-5 h-5 text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold leading-tight">Skills</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Reusable agent behaviours and prompt fragments — install, update, and manage them here.
          </p>
        </div>
      </div>

      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2">
          <Switch
            id="show-uninstalled"
            checked={showUninstalled}
            onCheckedChange={setShowUninstalled}
          />
          <Label htmlFor="show-uninstalled" className="text-sm text-muted-foreground cursor-pointer">
            Show uninstalled
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id="show-bundled"
            checked={showBundled}
            onCheckedChange={setShowBundled}
          />
          <Label htmlFor="show-bundled" className="text-sm text-muted-foreground cursor-pointer">
            Show built-in
          </Label>
        </div>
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
        <div className="flex flex-col items-center justify-center text-center py-12">
          <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
            <Sparkles className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">
            {query ? "No skills match" : "No skills to show"}
          </p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            {query ? `Nothing matched "${query}". Try a different search term.` : "Toggle 'Show built-in' to see all skills, or install a new skill to get started."}
          </p>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="bg-card rounded-2xl border border-border divide-y divide-border shadow-sm overflow-hidden">
          {filtered.map((skill) => (
            <SkillRow key={skill.skillKey} skill={skill} />
          ))}
        </div>
      )}
      </div>
    </PageShell>
  );
}
