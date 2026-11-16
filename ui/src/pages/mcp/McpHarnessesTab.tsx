import { useState } from "react";
import { ChevronDown, Download } from "lucide-react";
import { SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { CopyBlock, HarnessConnect } from "@/components/mcp/HarnessSetup";
import { Button } from "@/components/ui/button";
import { HARNESS_SKILL_FALLBACK, HARNESS_SKILL_LOCATIONS, harnessStdioConfig } from "@/lib/harnessConnect";
import { heldKeySecret, type HarnessKeyRecord, type HeldHarnessKey } from "@/lib/harnessKeys";
import { HARNESS_SKILL_FILE_NAME, HARNESS_SKILL_TEXT, HARNESS_SKILL_VERSION } from "@/lib/harnessSkill";
import { MCP_TAB_DESCRIPTIONS } from "@/lib/mcpTabs";
import { cn } from "@/lib/utils";

const SURFACE_CLASS = "rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5";

/**
 * Admin › MCP › Harnesses: set up a harness with the key the Access tab holds,
 * then the Player One skill it saves and the config for clients that run only
 * local servers. With no key held, everything says `<your key>`, and Choose a
 * key goes back to Access.
 */
export function McpHarnessesTab({
  origin,
  held,
  chosen,
  revealed,
  onKeyCopied,
  onNeedKey,
  onPasted,
  onNewKey,
}: {
  origin: string;
  held: HeldHarnessKey | null;
  /** The existing key chosen on Access whose secret the page does not hold. */
  chosen: HarnessKeyRecord | null;
  revealed: boolean;
  onKeyCopied: () => void;
  onNeedKey: () => void;
  onPasted: (token: string) => void;
  onNewKey: () => void;
}) {
  const heldMask = heldKeySecret(held, revealed, onKeyCopied);
  // The skill runs to a few hundred lines; it opens on request, so the setup above stays the page.
  const [skillShown, setSkillShown] = useState(false);
  const skillHref = `data:text/markdown;charset=utf-8,${encodeURIComponent(HARNESS_SKILL_TEXT)}`;

  return (
    <div className="space-y-10">
      <section aria-labelledby="mcp-harnesses-heading" className="space-y-5" data-assist-surface="Admin › MCP › Harness">
        <SectionHeader
          headingId="mcp-harnesses-heading"
          title="Set up a harness"
          testId="mcp-harnesses-header"
          description={MCP_TAB_DESCRIPTIONS.harnesses}
        />
        <div className={SURFACE_CLASS}>
          <HarnessConnect
            origin={origin}
            held={held}
            chosen={chosen}
            revealed={revealed}
            onNeedKey={onNeedKey}
            onKeyCopied={onKeyCopied}
            onPasted={onPasted}
            onNewKey={onNewKey}
          />
        </div>
      </section>

      <section aria-labelledby="mcp-skill-heading" className="space-y-3" data-mcp-panel="skill">
        <SubsectionHeader
          headingId="mcp-skill-heading"
          title="The Player One skill"
          note={HARNESS_SKILL_VERSION ? `version ${HARNESS_SKILL_VERSION}` : undefined}
          description="What a harness reads to know how to work with Player One. The prompts above have it saved for you."
          action={
            <Button asChild variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS}>
              <a href={skillHref} download={HARNESS_SKILL_FILE_NAME}>
                <Download className="h-4 w-4" aria-hidden="true" />
                Download {HARNESS_SKILL_FILE_NAME}
              </a>
            </Button>
          }
        />
        <div className={`${SURFACE_CLASS} space-y-4`}>
          <div className="space-y-1.5 text-xs text-muted-foreground">
            <p>
              To save it by hand, name it <code className="font-mono text-foreground">{HARNESS_SKILL_FILE_NAME}</code> in the
              folder your harness reads:
            </p>
            <ul className="space-y-1" data-mcp-skill-locations>
              {HARNESS_SKILL_LOCATIONS.map((location) => (
                <li key={location.harness}>
                  <span className="font-medium text-foreground">{location.harness}</span> ·{" "}
                  <code className="font-mono">{location.user}</code> for every project, or{" "}
                  <code className="font-mono">{location.project}</code> for one
                </li>
              ))}
              <li>{HARNESS_SKILL_FALLBACK}</li>
            </ul>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(KEYS_ACTION_BUTTON_CLASS, "-ml-3 text-muted-foreground hover:text-foreground")}
            aria-expanded={skillShown}
            aria-controls="mcp-skill-text"
            onClick={() => setSkillShown((shown) => !shown)}
          >
            <ChevronDown className={cn("h-4 w-4 transition-transform duration-150", skillShown && "rotate-180")} aria-hidden="true" />
            {skillShown ? "Hide the skill" : "Show the skill"}
          </Button>
          {skillShown ? (
            <div id="mcp-skill-text">
              <CopyBlock
                label="The Player One skill"
                hint={HARNESS_SKILL_VERSION ? `version ${HARNESS_SKILL_VERSION}` : undefined}
                text={HARNESS_SKILL_TEXT}
                copyWhat="Player One skill"
                wrap
              />
            </div>
          ) : null}
        </div>
      </section>

      <section aria-labelledby="mcp-stdio-heading" className="space-y-3" data-mcp-panel="stdio">
        <SubsectionHeader
          headingId="mcp-stdio-heading"
          title="Clients that run only local servers"
          description="Such as Claude Desktop. mcp-remote bridges them to Player One and needs Node.js on that computer."
        />
        <div className={`${SURFACE_CLASS} space-y-3`}>
          <p className="text-xs text-muted-foreground">
            Add this to the client&rsquo;s MCP config (for Claude Desktop,{" "}
            <code className="font-mono text-foreground">claude_desktop_config.json</code>), then restart it.
          </p>
          <CopyBlock
            label="Local server config"
            text={harnessStdioConfig(origin, held?.token ?? null)}
            copyWhat="Stdio config"
            secret={heldMask}
          />
        </div>
      </section>
    </div>
  );
}
