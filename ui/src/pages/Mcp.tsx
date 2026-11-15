import { useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Copy, Download, KeyRound, TerminalSquare } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { Button } from "@/components/ui/button";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { CopyBlock, HarnessConnect } from "@/components/mcp/HarnessSetup";
import { HarnessKeyPicker } from "@/components/mcp/HarnessKeyPicker";
import { SignedConnections } from "@/components/mcp/SignedConnections";
import { useGateway } from "@/gateway/hooks";
import { MCP_MODEL_LABEL, MCP_OWNER_LABEL, MCP_SCOPE_CHOICES } from "@/lib/apiKeyScopes";
import { copyText } from "@/lib/copy-text";
import {
  HARNESS_KEYS_PATH,
  HARNESS_SKILL_FALLBACK,
  HARNESS_SKILL_LOCATIONS,
  HARNESS_WATCH_PROMPT,
  harnessStdioConfig,
  mcpEndpointUrl,
} from "@/lib/harnessConnect";
import {
  heldKeySecret,
  UNSAVED_HARNESS_KEY_WARNING,
  useHarnessKeyChoice,
  useLiveHarnessKeys,
} from "@/lib/harnessKeys";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import { HARNESS_SKILL_FILE_NAME, HARNESS_SKILL_TEXT, HARNESS_SKILL_VERSION } from "@/lib/harnessSkill";
import { MCP_ANY_SCOPE, MCP_TOOL_SUMMARIES } from "@/lib/mcpTools";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";

/**
 * Admin > Communications > MCP: connect a coding harness (Claude Code, Codex,
 * Cursor, VS Code, or any MCP client) to this instance, in three short steps
 * (private-repo/1p/plans/easy-mcp/PLAN.md; lane 7 of private-repo/1p/plans/easy-mcp/details/build-log.md).
 *
 * 1. Key: create one, or choose an existing one and paste or reissue it. The
 *    page then holds the secret in memory, and never in browser storage.
 * 2. Harness: one prompt that has the harness do everything itself, or the
 *    command and a short prompt to do it by hand, all with the key filled in.
 * 3. Watch: the line that has the harness take up work Player One leaves for it.
 *
 * Those steps and the detail in closed panels under them are the section
 * Connect a harness, the inbound side. The second section is Signed
 * connections (`components/mcp/SignedConnections`): the services this
 * installation signs its requests to with its own identity, the outbound
 * side. The page is instance-wide, so it ignores the project scope.
 */

const MCP_ASSIST_DEF = defineAssist({
  id: "admin-mcp",
  title: "MCP",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain each step, what the prompts do, what a harness may do and what reissuing a key means. Keys are created, pasted and reissued by the operator on this page; no agent tool does any of it, and the assistant never sees a key.",
  },
  summary:
    "Admin > Communications > MCP, in two sections. First, Connect a harness: connect a coding harness such as Claude " +
    "Code, Codex, Cursor or VS Code to this installation over MCP. It starts with the Server address (this installation's " +
    "address followed by /mcp) with Copy, and Manage keys in the page header goes to API keys > MCP. Then three steps. 1, Key: a dropdown to create a new key (a name, what it may do as toggles, " +
    "Read, Chat, Decide, Notify and Memory on and Owner off, and an expiry) or choose an existing MCP key and either " +
    "paste the key the operator saved or reissue it. The key the page holds is shown masked with Show and Copy. " +
    "2, Harness: tabs for Claude Code (the default), Codex, Cursor, VS Code and Other, each with Let the agent do it " +
    "(one prompt to paste into the harness, which adds Player One's server to its own settings, says what the operator " +
    "must do for it to load, calls the setup tool, saves the Player One skill and says what it can do) and Do it myself " +
    "(the command or config, then a short setup prompt). 3, Watch: an optional line to paste when the harness " +
    "should watch its Player One inbox. Under them, More about harnesses holds closed panels: What a harness can do, The " +
    "Player One skill, and Stdio-only clients. " +
    "Second, Signed connections: the services this installation signs requests to, each a row with a state tag (Signing, " +
    "Off, or Not signing while the identity cannot be read), its origin, signed paths and MCP server, an on switch, Edit " +
    "and Remove, added with Add connection, whose form has a Meme button that fills it in; then this installation's key " +
    "ID and public key with copy buttons, to give a service such as Meme so it can link the installation to the operator's account.",
  context:
    "Player One keeps only a fingerprint of each key, so an existing key's secret can never be shown again. Pasting it " +
    "keeps it in the page's memory only. Reissuing gives the same key (same id, contact, permissions and history) a " +
    "new secret and stops the old one at once, everywhere it is used. The held key is filled into every prompt and " +
    "command, shown masked until Show is pressed, and forgotten when the operator leaves the page. With no key held, " +
    "everything says <your key>. Owner is off by default: with it on, the harness's chat messages carry the " +
    "operator's authority, so agents may use owner-only tools for it. Player One never starts or pushes to a harness: the " +
    "operator starts it and pastes the Watch line, and it reads its inbox and answers in the same chat.",
  skills: ["ui-mcp"],
  panel: {
    title: "MCP",
    placeholder: "Ask about connecting a harness…",
  },
  prompts: [
    {
      id: "connect-a-harness",
      label: "Help me connect my harness",
      prompt: "Help me connect my coding harness to Player One: which key to use, what to paste where, and how to check it worked.",
    },
  ],
});

/** Each scope a key can be given, with the tools it opens, in the order the key form offers them. */
const TOOLS_BY_SCOPE = [
  {
    scope: MCP_ANY_SCOPE,
    label: "Every key",
    hint: "Needs nothing on.",
    tools: MCP_TOOL_SUMMARIES.filter((tool) => tool.scope === MCP_ANY_SCOPE),
  },
  ...MCP_SCOPE_CHOICES.map((choice) => ({
    scope: choice.scope,
    label: choice.label,
    hint: choice.hint,
    tools: MCP_TOOL_SUMMARIES.filter((tool) => tool.scope === choice.scope),
    // The page lists a scope that opens no tool of its own (the model scope) in its own block.
  })).filter((group) => group.tools.length > 0),
];

function Step({
  n,
  title,
  hint,
  id,
  children,
}: {
  n: number;
  title: string;
  hint: string;
  id: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3 px-4 py-5 sm:gap-4 sm:px-5" aria-labelledby={id}>
      <span
        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))] text-xs font-semibold text-foreground [corner-shape:round]"
        aria-hidden="true"
      >
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <div className="space-y-0.5">
          <h3 id={id} className="text-base font-semibold text-foreground">
            {title}
          </h3>
          <p className="text-sm text-muted-foreground">{hint}</p>
        </div>
        {children}
      </div>
    </li>
  );
}

function Panel({ value, title, children }: { value: string; title: string; children: ReactNode }) {
  return (
    <AccordionItem value={value} className="border-border px-4 last:border-b-0 sm:px-5" data-mcp-panel={value}>
      <AccordionTrigger className="min-h-11 py-3 text-sm font-medium hover:no-underline">{title}</AccordionTrigger>
      <AccordionContent className="space-y-3">{children}</AccordionContent>
    </AccordionItem>
  );
}

export default function Mcp() {
  useAssistDefinition(MCP_ASSIST_DEF, "page");
  const gw = useGateway();
  // The origin the runtime answers on, as the LLM Endpoints page builds its
  // URLs; the page's own origin when the gateway has not said.
  const origin = gw.httpBaseUrl || window.location.origin;
  const serverUrl = mcpEndpointUrl(origin);
  const { keys, refresh } = useLiveHarnessKeys();
  const keyChoice = useHarnessKeyChoice();
  const keyStep = useRef<HTMLDivElement>(null);
  const secret = heldKeySecret(keyChoice.held, keyChoice.revealed, keyChoice.markHeldCopied);
  // A key just made or reissued lives only on this page until it is copied.
  useUnsavedChangesWarning(keyChoice.unsavedKey, UNSAVED_HARNESS_KEY_WARNING);
  const skillHref = `data:text/markdown;charset=utf-8,${encodeURIComponent(HARNESS_SKILL_TEXT)}`;

  const backToKey = () => {
    keyStep.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    keyStep.current?.querySelector<HTMLElement>("[data-harness-key-select]")?.focus();
  };

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={TerminalSquare}
          title="MCP"
          titleAction={
            <AssistExplainButton
              prompt="Explain how a coding harness connects to Player One over MCP, what it can do here, and what I should keep in mind."
              title="Help with MCP"
            />
          }
          description="Connect coding harnesses such as Claude Code to this instance, and let its agents sign in to outside services and use their MCP servers."
          actions={
            <Button asChild variant="outline" size="sm" className="relative h-8 gap-1.5 px-3 text-xs">
              <Link to={HARNESS_KEYS_PATH}>
                {/* A 44px press on a touch screen. */}
                <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                Manage keys
              </Link>
            </Button>
          }
        />
      )}
    >
      <div className="space-y-12" data-mcp-page data-assist-surface="Admin › MCP">
        <section aria-labelledby="mcp-harness-heading" className="space-y-5">
          <SectionHeader
            headingId="mcp-harness-heading"
            title="Connect a harness"
            testId="mcp-harness-header"
            description="Claude Code, Codex, Cursor or any MCP client connects at this address with a key of its own. It can then read your chats, talk to your agents and take on work they leave for it."
          />

          <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[7rem_minmax(0,1fr)] sm:items-center">
            <span className="text-xs font-medium text-muted-foreground">Server address</span>
            <div className="flex min-w-0 items-center gap-2">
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

          <ol className="rounded-xl bg-card shadow-surface divide-y divide-border">
            <Step n={1} id="mcp-step-key" title="Key" hint="The key your harness connects with.">
              <div ref={keyStep} className="scroll-mt-24" data-assist-surface="Admin › MCP › Key">
                <HarnessKeyPicker keys={keys} choice={keyChoice} onKeysChanged={refresh} />
              </div>
            </Step>
            <Step n={2} id="mcp-step-harness" title="Harness" hint="Pick yours, then paste one prompt into it.">
              <div data-assist-surface="Admin › MCP › Harness">
                <HarnessConnect
                  origin={origin}
                  held={keyChoice.held}
                  revealed={keyChoice.revealed}
                  onNeedKey={backToKey}
                  onKeyCopied={keyChoice.markHeldCopied}
                />
              </div>
            </Step>
            <Step n={3} id="mcp-step-watch" title="Watch" hint="Optional: when you want it to take up work Player One's agents leave for it.">
              <CopyBlock label="Paste into your harness" text={HARNESS_WATCH_PROMPT} copyWhat="Watch prompt" wrap />
            </Step>
          </ol>

          <div className="space-y-3">
            <SubsectionHeader title="More about harnesses" />
            <Accordion type="multiple" className="rounded-xl bg-card shadow-surface" data-assist-surface="Admin › MCP › More">
              <Panel value="capabilities" title="What a harness can do">
                <p className="text-xs text-muted-foreground">
                  A harness sees only the tools its key allows. You choose them when you create the key.
                </p>
                <div className="divide-y divide-border" data-mcp-capabilities>
                  {TOOLS_BY_SCOPE.map((group) => (
                    <div
                      key={group.scope}
                      className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-4"
                      data-mcp-scope={group.scope}
                    >
                      <div className="sm:w-40 sm:shrink-0">
                        <div className="text-sm font-medium text-foreground">{group.label}</div>
                        <div className="text-xs text-muted-foreground">{group.hint}</div>
                      </div>
                      <ul className="min-w-0 flex-1 space-y-0.5 text-xs text-muted-foreground">
                        {group.tools.map((tool) => (
                          <li key={tool.name}>
                            <code className="font-mono text-foreground">{tool.name}</code> · {tool.what}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-4" data-mcp-scope="mcp.model">
                    <div className="sm:w-40 sm:shrink-0">
                      <div className="text-sm font-medium text-foreground">{MCP_MODEL_LABEL}</div>
                      <div className="text-xs text-muted-foreground">Off unless you turn it on. Needs Chat.</div>
                    </div>
                    <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                      A message that is only <code className="font-mono text-foreground">/model provider/model</code>{" "}
                      sets the model of a chat the harness started or was given, and{" "}
                      <code className="font-mono text-foreground">/model</code> alone reads it. Player One answers with
                      one line in the chat. No other command in a message is run.
                    </p>
                  </div>
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-4" data-mcp-scope="mcp.owner">
                    <div className="sm:w-40 sm:shrink-0">
                      <div className="text-sm font-medium text-foreground">{MCP_OWNER_LABEL}</div>
                      <div className="text-xs text-muted-foreground">Off unless you turn it on. Needs Chat.</div>
                    </div>
                    <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                      Agents treat the harness's messages with your authority, owner-only tools included. Without it,
                      what the harness says is shown as its own and never carries your authority. Turn it on only for a
                      harness you trust as yourself.
                    </p>
                  </div>
                </div>
              </Panel>

              <Panel value="skill" title="The Player One skill">
                <p className="text-xs text-muted-foreground">
                  The prompts have the harness save this itself.
                  {HARNESS_SKILL_VERSION ? <> This is version {HARNESS_SKILL_VERSION}.</> : null} To do it by hand, save
                  it as <code className="font-mono">{HARNESS_SKILL_FILE_NAME}</code> in the folder your harness reads:
                </p>
                <ul className="space-y-1 text-xs text-muted-foreground" data-mcp-skill-locations>
                  {HARNESS_SKILL_LOCATIONS.map((location) => (
                    <li key={location.harness}>
                      <span className="font-medium text-foreground">{location.harness}</span> ·{" "}
                      <code className="font-mono">{location.user}</code> for every project, or{" "}
                      <code className="font-mono">{location.project}</code> for one
                    </li>
                  ))}
                  <li>{HARNESS_SKILL_FALLBACK}</li>
                </ul>
                <Button asChild variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS}>
                  <a href={skillHref} download={HARNESS_SKILL_FILE_NAME}>
                    <Download aria-hidden="true" />
                    Download {HARNESS_SKILL_FILE_NAME}
                  </a>
                </Button>
                <CopyBlock
                  label="The Player One skill"
                  hint={HARNESS_SKILL_VERSION ? `version ${HARNESS_SKILL_VERSION}` : undefined}
                  text={HARNESS_SKILL_TEXT}
                  copyWhat="Player One skill"
                  wrap
                />
              </Panel>

              <Panel value="stdio" title="Stdio-only clients">
                <p className="text-xs text-muted-foreground">
                  Some clients, such as Claude Desktop, run only local servers. <code className="font-mono">mcp-remote</code>{" "}
                  bridges them to Player One and needs Node.js on that computer. Add this to the client's MCP config (for Claude
                  Desktop, <code className="font-mono">claude_desktop_config.json</code>), then restart it.
                </p>
                <CopyBlock
                  label="Local server config"
                  text={harnessStdioConfig(origin, keyChoice.held?.token ?? null)}
                  copyWhat="Stdio config"
                  secret={secret}
                />
              </Panel>
            </Accordion>
          </div>
        </section>

        <SignedConnections />
      </div>
    </PageShell>
  );
}
