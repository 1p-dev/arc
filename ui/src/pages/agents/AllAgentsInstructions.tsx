import { ChevronLeft, Globe } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import InstructionsEditor from "@/components/InstructionsEditor";
import { SectionHeader } from "@/components/SectionHeader";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { defineAssist } from "@/site-assist/schema";
import { AGENTS_ROUTE } from "./agents-routes";

const ALL_AGENTS_ASSIST_DEF = defineAssist({
  id: "agents-all",
  title: "All agents",
  coverage: {
    level: "full",
    notes:
      "The operator edits ALL-AGENTS.md here, and below it HARNESS-AGENTS.md (the practices every harness " +
      "agent is handed), saved at once. An agent changes either only with the operator's yes: the file " +
      "tools refuse them, and the instructions tool (action=read, then action=edit with the whole new " +
      "file) puts a card in the operator's chat showing exactly the text it would write.",
  },
  summary:
    "Site-wide instructions. ALL-AGENTS.md is loaded into every agent's prompt on this Player One site, ahead " +
    "of the project file and the agent's own AGENTS.md. Every line costs recurring prompt tokens on " +
    "every turn of every agent, so the file stays short and is consolidated rather than appended to. A second " +
    "section, Instructions for every harness agent, holds HARNESS-AGENTS.md: the practices every harness " +
    "agent is handed at the start of a session, after the site file. Blank is fine there: nothing is handed.",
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
      id: "review-harness-practices",
      label: "Review the harness practices",
      prompt:
        "Read the instructions for every harness agent (HARNESS-AGENTS.md) and tell me whether each line " +
        "still earns its place, and what to change.",
    },
    {
      id: "add-site-rule",
      label: "Add a site-wide rule",
      mode: "draft",
      prompt:
        "I want a rule that applies to every agent on this site. Ask me what it is, confirm it really " +
        "belongs at site scope, then ask to add it to ALL-AGENTS.md as briefly as possible, with the " +
        "instructions tool, so I approve the whole file on a card.",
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
      <div className="space-y-10">
        <section aria-labelledby="all-agents-instructions-heading" className="space-y-4">
          <SectionHeader headingId="all-agents-instructions-heading" title="Instructions for every agent" />
          <InstructionsEditor
            target={{ scope: "site" }}
            surfaceLabel="Agents › All agents"
            description="Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site, on every turn."
          />
        </section>

        <section aria-labelledby="harness-agents-instructions-heading" className="space-y-4">
          <SectionHeader
            headingId="harness-agents-instructions-heading"
            title="Instructions for every harness agent"
            description="The practices every harness agent is handed at the start of a session, after the instructions above. Blank is fine: a harness agent is then handed nothing from here."
          />
          <InstructionsEditor
            target={{ scope: "harness" }}
            surfaceLabel="Agents › All agents › Harness agents"
            description="Instructions in HARNESS-AGENTS.md are handed to every harness agent on this Player One site, at the start of each session."
            emptyText="Nothing here: harness agents are handed no shared practices. Saving text creates the file; saving it blank removes it."
          />
        </section>
      </div>
    </PageShell>
  );
}
