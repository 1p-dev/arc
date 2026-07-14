/* eslint-disable react-refresh/only-export-components */
import { Check, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";

interface ToolsLoadedCardProps {
  toolsets: string[];
  tools: string[];
  bumpsRemaining?: number;
  align?: "start" | "end";
}

/**
 * Renders the synthetic auto-continuation message that the runtime injects
 * after `tools_load` so the user does not need to type "continue".
 *
 * The plugin emits a user message of the form
 *   `[[oc:tools-loaded]] {"toolsets":["job-admin"],"tools":["job_create",...],"bumpsRemaining":4}`
 * which `UserMessage` detects and replaces with this card. Successful
 * `tools_load` activity reuses the same presentation instead of showing its
 * internal result envelope as JSON.
 */
export function ToolsLoadedCard({
  toolsets,
  tools,
  bumpsRemaining,
  align = "end",
}: ToolsLoadedCardProps) {
  const loadedLabel = toolsets.length > 0
    ? `Loaded ${toolsets.length} toolset${toolsets.length === 1 ? "" : "s"}`
    : `Loaded ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
  // This card remains in history after the continuation finishes, so keep it
  // factual. The live active state comes from gateway sessionActivity.
  const headline = loadedLabel;

  const subline = toolsets.length > 0
    ? toolsets.join(", ")
    : tools.slice(0, 4).join(", ") + (tools.length > 4 ? `, +${tools.length - 4} more` : "");

  return (
    <div className={cn("flex w-full", align === "end" ? "justify-end" : "justify-start")}>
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
          <span className="opacity-70">· {subline}</span>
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

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function resultRecord(result: unknown): Record<string, unknown> | null {
  if (typeof result === "string") {
    try {
      const parsed: unknown = JSON.parse(result);
      return parsed && typeof parsed === "object"
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }
  return result && typeof result === "object"
    ? result as Record<string, unknown>
    : null;
}

/**
 * Normalises the successful result envelope returned by `tools_load` so tool
 * activity can use the same compact widget as the automatic continuation row.
 * Failure and foreign result shapes deliberately fall back to the generic
 * result renderer, which preserves their diagnostic detail.
 */
export function parseToolsLoadResult(result: unknown): ParsedToolsLoaded | null {
  const data = resultRecord(result);
  if (!data || data.status !== "ok") return null;

  const autoBump = data.autoBump && typeof data.autoBump === "object"
    ? data.autoBump as Record<string, unknown>
    : null;
  return {
    toolsets: stringList(data.toolsets),
    tools: stringList(data.loaded),
    bumpsRemaining: typeof autoBump?.remaining === "number"
      ? autoBump.remaining
      : undefined,
  };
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
      toolsets: stringList(data?.toolsets),
      tools: stringList(data?.tools),
      bumpsRemaining: typeof data?.bumpsRemaining === "number" ? data.bumpsRemaining : undefined,
    };
  } catch {
    return { toolsets: [], tools: [] };
  }
}
