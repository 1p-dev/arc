import { X } from "lucide-react";
import type { DeclaredSkillSource, UnresolvedSkill } from "@/monitors/hooks";
import { NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";

const SOURCE_LABEL: Record<DeclaredSkillSource, string> = {
  "force-loaded": "Force-loaded",
  hinted: "Hinted",
  skills: "Allowed skills",
  preloadSkills: "Loaded at start",
};

/**
 * The skill names an agent is set up with that exist nowhere (#899). The list
 * below this notice shows only skills that exist, so without it such a name is
 * invisible and the agent quietly runs without it. Which names these are is
 * the runtime's answer (`skills.status` with an agentId); this only shows it.
 * A force-loaded or hinted name can be removed here; the others were written
 * when the agent was created and are shown so the gap is visible.
 */
export default function UnresolvedSkillsNotice({
  unresolved,
  onRemove,
  disabled,
}: {
  unresolved: UnresolvedSkill[];
  /** Remove a force-loaded or hinted name from the agent's skills. */
  onRemove?: (name: string) => void;
  disabled?: boolean;
}) {
  if (unresolved.length === 0) return null;
  return (
    <section
      aria-labelledby="unresolved-skills-heading"
      data-notice="warning"
      className={noticeClassName({ tone: "warning", accent: true })}
    >
      <NoticeTitle>
        <h3 id="unresolved-skills-heading">
          Not found ({unresolved.length})
        </h3>
      </NoticeTitle>
      <NoticeText>
        This agent is set up with these skills, but no skill by that name exists, so it works without them.
      </NoticeText>
      <ul className="mt-2 divide-y divide-border/50">
        {unresolved.map((skill) => {
          const removable = skill.declaredIn.some((source) => source === "force-loaded" || source === "hinted");
          return (
            <li key={skill.name} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">{skill.name}</span>
                  <span className="shrink-0 rounded bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning">
                    Not found
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {skill.declaredIn.map((source) => SOURCE_LABEL[source] ?? source).join(", ")}
                </p>
              </div>
              {removable && onRemove && (
                <button
                  type="button"
                  onClick={() => onRemove(skill.name)}
                  disabled={disabled}
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  aria-label={`Remove ${skill.name}`}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  Remove
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
