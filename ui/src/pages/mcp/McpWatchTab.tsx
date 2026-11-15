import { SectionHeader } from "@/components/SectionHeader";
import { CopyBlock } from "@/components/mcp/HarnessSetup";
import { HARNESS_WATCH_PROMPT } from "@/lib/harnessConnect";
import { MCP_TAB_DESCRIPTIONS } from "@/lib/mcpTabs";

/**
 * Admin › MCP › Watch: the line to paste into a connected harness when it
 * should take up the work Player One's agents leave for it. Optional, and
 * the harness does the watching: Player One never starts one or pushes to it.
 */
export function McpWatchTab() {
  return (
    <section aria-labelledby="mcp-watch-heading" className="space-y-5" data-assist-surface="Admin › MCP › Watch">
      <SectionHeader headingId="mcp-watch-heading" title="Watch" testId="mcp-watch-header" description={MCP_TAB_DESCRIPTIONS.watch} />
      <div className="space-y-4 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5" id="mcp-step-watch">
        <CopyBlock label="Paste into your harness" text={HARNESS_WATCH_PROMPT} copyWhat="Watch prompt" wrap />
        <ul className="space-y-1.5 text-xs text-muted-foreground">
          <li>Optional: a harness you only call on yourself needs none of it.</li>
          <li>
            Player One never starts a harness or pushes to one. Start it yourself and paste the line; it then reads its
            inbox, takes up what arrives and answers in the same chat.
          </li>
          <li>What it says back shows in the chat under its own name, never as yours.</li>
        </ul>
      </div>
    </section>
  );
}
