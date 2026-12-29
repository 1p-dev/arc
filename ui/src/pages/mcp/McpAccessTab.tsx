import { useEffect, useRef } from "react";
import { ArrowRight, Copy } from "lucide-react";
import { SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { HarnessKeyPicker } from "@/components/mcp/HarnessKeyPicker";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/copy-text";
import type { HarnessKeyChoice, HarnessKeyRecord } from "@/lib/harnessKeys";
import { MCP_TAB_DESCRIPTIONS } from "@/lib/mcpTabs";
import { cn } from "@/lib/utils";

/**
 * Admin › MCP › Access: the address a harness connects to and the key it
 * connects with (create one, or take one you have by pasting or reissuing
 * it). The key the page holds stays while the operator moves between tabs, so
 * the Harnesses tab carries it; once one is held, a button goes there.
 */
export function McpAccessTab({
  serverUrl,
  keys,
  choice,
  onKeysChanged,
  focusKey,
  onKeyFocused,
  onNext,
}: {
  serverUrl: string;
  keys: HarnessKeyRecord[] | null;
  choice: HarnessKeyChoice;
  onKeysChanged: () => void;
  /** Arrived from Choose a key on another tab: put the focus on the key's dropdown. */
  focusKey: boolean;
  onKeyFocused: () => void;
  onNext: () => void;
}) {
  const keyStep = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusKey) return;
    keyStep.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    keyStep.current?.querySelector<HTMLElement>("[data-harness-key-select]")?.focus();
    onKeyFocused();
  }, [focusKey, onKeyFocused]);

  return (
    <section aria-labelledby="mcp-access-heading" className="space-y-8" data-assist-surface="Admin › MCP › Access">
      <SectionHeader headingId="mcp-access-heading" title="Access" testId="mcp-access-header" description={MCP_TAB_DESCRIPTIONS.access} />

      <div className="space-y-3">
        <SubsectionHeader title="Server address" description="Every harness connects here, with its own key." />
        <div className="flex min-w-0 items-center gap-2 rounded-xl bg-card px-4 py-3 shadow-surface sm:px-5">
          <code
            className="min-w-0 flex-1 break-all rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs leading-5 text-foreground"
            title={serverUrl}
            data-mcp-server-url
          >
            {serverUrl}
          </code>
          <Button
            variant="outline"
            size="sm"
            className={cn(KEYS_ACTION_BUTTON_CLASS, "shrink-0")}
            title="Copy server address"
            aria-label="Copy server address"
            onClick={() => copyText(serverUrl, "Server address")}
          >
            <Copy className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">Copy</span>
          </Button>
        </div>
      </div>

      <div className="space-y-3" id="mcp-step-key">
        <SubsectionHeader
          title="Key"
          description="Create a key for this harness, or take one you have: paste the key you saved, or reissue it."
        />
        <div ref={keyStep} className="scroll-mt-24 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5" data-assist-surface="Admin › MCP › Key">
          <HarnessKeyPicker keys={keys} choice={choice} onKeysChanged={onKeysChanged} flush />
        </div>
      </div>

      {choice.held ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted-foreground">Next, set up your harness with this key.</p>
          <Button type="button" size="sm" className={KEYS_ACTION_BUTTON_CLASS} onClick={onNext}>
            Set up a harness
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </section>
  );
}
