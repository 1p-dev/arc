/* eslint-disable react-refresh/only-export-components */
import { Wrench } from "lucide-react";
import { ActivityDetail } from "@/components/assistant-ui/thread/ActivityDetail";

export {
  parseToolsLoadResult,
  parseToolsLoadedMarker,
  type ParsedToolsLoaded,
} from "@/lib/tools-loaded";

interface ToolsLoadedCardProps {
  toolsets: string[];
  tools: string[];
  bumpsRemaining?: number;
  className?: string;
}

/**
 * Renders the synthetic auto-continuation message that the runtime injects
 * after `tools_load` so the user does not need to type "continue".
 *
 * The plugin emits a user message of the form
 *   `[[oc:tools-loaded]] {"toolsets":["job-admin"],"tools":["job_create",...],"bumpsRemaining":4}`
 * which `UserMessage` detects and replaces with the standard activity detail
 * treatment. Successful `tools_load` activity reuses it instead of showing
 * its internal result envelope as JSON.
 */
export function ToolsLoadedCard({
  toolsets,
  tools,
  bumpsRemaining,
  className,
}: ToolsLoadedCardProps) {
  const subline = toolsets.length > 0
    ? toolsets.join(", ")
    : tools.slice(0, 4).join(", ") + (tools.length > 4 ? `, +${tools.length - 4} more` : "");

  return (
    <ActivityDetail icon={Wrench} label="Tools loaded" className={className}>
      <div className="space-y-0.5 text-xs leading-relaxed text-muted-foreground">
        {subline && <p>{subline}</p>}
        {typeof bumpsRemaining === "number" && bumpsRemaining <= 1 && (
          <p className="text-[10px] text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]">
            {bumpsRemaining} bump{bumpsRemaining === 1 ? "" : "s"} left
          </p>
        )}
      </div>
    </ActivityDetail>
  );
}
