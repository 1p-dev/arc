import { ChevronLeft, Globe } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import InstructionsEditor from "@/components/InstructionsEditor";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { defineAssist } from "@/site-assist/schema";
import { AGENTS_ROUTE } from "./agents-routes";

const ALL_AGENTS_ASSIST_DEF = defineAssist({
  id: "agents-all",
  title: "All agents",
  coverage: {
    level: "full",
    notes:
      "The operator edits ALL-AGENTS.md here; agents can also write the same file directly, because " +
      "every agent prompt carries its resolved path.",
  },
  summary:
    "Site-wide instructions. ALL-AGENTS.md is loaded into every agent's prompt on this Player One site, ahead " +
    "of the project file and the agent's own AGENTS.md. Every line costs recurring prompt tokens on " +
    "every turn of every agent, so the file stays short and is consolidated rather than appended to.",
  skills: ["ui-agents"],
  panel: {
    title: "All agents",
    placeholder: "Ask about site-wide instructions…",
    greeting:
      "ALL-AGENTS.md applies to every agent here. Tell me the rule and I'll keep it short.",
  },
  prompts: [
    {
      id: "review-all-agents",
      label: "Review these instructions",
      prompt:
        "Read ALL-AGENTS.md and tell me whether every line still needs to apply to every agent on this " +
        "site, and what could be removed or moved to a narrower scope.",
    },
    {
      id: "add-site-rule",
      label: "Add a site-wide rule",
      mode: "draft",
      prompt:
        "I want a rule that applies to every agent on this site. Ask me what it is, confirm it really " +
        "belongs at site scope, then add it to ALL-AGENTS.md as briefly as possible.",
    },
  ],
});

export default function AllAgentsInstructions() {
  useAssistDefinition(ALL_AGENTS_ASSIST_DEF, "page");

  return (
    <PageShell
      pageHeader={
        /* The page carries its own way back to the list at every width, where
           the top bar used to (private-repo/1p/plans/ui-shell/, B1 as overturned).
           The button sits level with the title chip's middle, to the nearest
           step of the scale. */
        <div className="flex items-start gap-3">
          <PageBackButton to={AGENTS_ROUTE} label="Back to Agents" className="mt-2" />
          <PageHeader
            className="min-w-0 flex-1"
            icon={Globe}
            title="All agents"
            description="Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site. Keep them short: every line adds recurring prompt tokens."
            actions={(
              <Button variant="outline" size="sm" asChild>
                <Link to={AGENTS_ROUTE}>
                  <ChevronLeft aria-hidden="true" className="h-4 w-4" />
                  Agents
                </Link>
              </Button>
            )}
          />
        </div>
      }
    >
      <InstructionsEditor
        target={{ scope: "site" }}
        surfaceLabel="Agents › All agents"
        description="Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site, on every turn."
      />
    </PageShell>
  );
}
