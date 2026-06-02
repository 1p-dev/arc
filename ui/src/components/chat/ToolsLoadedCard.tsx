/* eslint-disable react-refresh/only-export-components */
import { Check, Wrench } from "lucide-react";

interface ToolsLoadedCardProps {
  toolsets: string[];
  tools: string[];
  bumpsRemaining?: number;
}

/**
 * Renders the synthetic auto-continuation message that the runtime injects
 * after `tools_load` so the user does not need to type "continue".
 *
 * The plugin emits a user message of the form
 *   `[[oc:tools-loaded]] {"toolsets":["job-admin"],"tools":["job_create",...],"bumpsRemaining":4}`
 * which `UserMessage` detects and replaces with this card.
 */
export function ToolsLoadedCard({ toolsets, tools, bumpsRemaining }: ToolsLoadedCardProps) {
  const loadedLabel = toolsets.length > 0
    ? `Loaded ${toolsets.length} toolset${toolsets.length === 1 ? "" : "s"}`
    : `Loaded ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
  // The runtime auto-continues the turn after a tools_load (auto-yield), so the
  // card explicitly reads as a continuation -- the operator sees the agent is
  // picking up with the new tools, not that the turn stalled.
  const headline = `${loadedLabel} · continuing`;

  const subline = toolsets.length > 0
    ? toolsets.join(", ")
    : tools.slice(0, 4).join(", ") + (tools.length > 4 ? `, +${tools.length - 4} more` : "");

  return (
    <div className="flex w-full justify-end">
      <div
        className="inline-flex items-center gap-2 rounded-full border border-[hsl(var(--status-done)/0.3)]
                   bg-[hsl(var(--status-done)/0.12)] px-3 py-1.5 text-xs text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]"
        title={
          tools.length > 0
            ? `Tools attached: ${tools.join(", ")}`
            : `Toolsets attached: ${toolsets.join(", ")}`
        }
      >
        <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[hsl(var(--status-done)/0.12)]">
          <Check className="h-3 w-3" strokeWidth={3} />
        </span>
        <Wrench className="h-3 w-3 opacity-60" />
        <span className="font-medium">{headline}</span>
        {subline && (
          <span className="opacity-70">— {subline}</span>
        )}
        {typeof bumpsRemaining === "number" && bumpsRemaining <= 1 && (
          <span className="ml-1 rounded-full bg-[hsl(var(--status-warn)/0.12)] px-1.5 py-0.5 text-[10px] text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]">
            {bumpsRemaining} bump{bumpsRemaining === 1 ? "" : "s"} left
          </span>
        )}
      </div>
    </div>
  );
}

const MARKER = "[[oc:tools-loaded]]";

export interface ParsedToolsLoaded {
  toolsets: string[];
  tools: string[];
  bumpsRemaining?: number;
}

/**
 * Detects the auto-continuation marker on a user message and parses its
 * payload. Returns null when the message is a normal user message.
 */
export function parseToolsLoadedMarker(text: string): ParsedToolsLoaded | null {
  if (!text.startsWith(MARKER)) return null;
  const rest = text.slice(MARKER.length).trim();
  if (!rest) return { toolsets: [], tools: [] };
  try {
    const data = JSON.parse(rest);
    return {
      toolsets: Array.isArray(data?.toolsets) ? data.toolsets.filter((x: unknown) => typeof x === "string") : [],
      tools: Array.isArray(data?.tools) ? data.tools.filter((x: unknown) => typeof x === "string") : [],
      bumpsRemaining: typeof data?.bumpsRemaining === "number" ? data.bumpsRemaining : undefined,
    };
  } catch {
    return { toolsets: [], tools: [] };
  }
}