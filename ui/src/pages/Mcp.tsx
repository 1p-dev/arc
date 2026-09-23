import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Copy, Download, KeyRound, TerminalSquare } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { CopyBlock, HarnessConnectList, HarnessSetupPromptBox } from "@/components/mcp/HarnessSetup";
import { useGateway } from "@/gateway/hooks";
import { MCP_SCOPE_CHOICES } from "@/lib/apiKeyScopes";
import { copyText } from "@/lib/copy-text";
import {
  HARNESS_KEY_PLACEHOLDER,
  HARNESS_KEYS_PATH,
  HARNESS_SKILL_FALLBACK,
  HARNESS_SKILL_LOCATIONS,
  mcpEndpointUrl,
} from "@/lib/harnessConnect";
import { HARNESS_SKILL_FILE_NAME, HARNESS_SKILL_TEXT, HARNESS_SKILL_VERSION } from "@/lib/harnessSkill";
import { MCP_ANY_SCOPE, MCP_TOOL_SUMMARIES } from "@/lib/mcpTools";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Admin > Communications > MCP: how a coding harness (Claude Code, Codex,
 * Cursor, VS Code, or any MCP client) connects to this instance, and what it
 * can do once it has (planning/easy-mcp/README.md).
 *
 * The one place the connection instructions live. Nothing here is a secret:
 * every line shows `<key>` where the key goes, and the key itself is only ever
 * shown by the dialog that creates it, on API keys > MCP, which links back
 * here. The page is instance-wide, so it ignores the project scope.
 */

const MCP_ASSIST_DEF = defineAssist({
  id: "admin-mcp",
  title: "MCP",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain how to connect a coding harness, what each line and the setup prompt do, and what a harness may do. Keys are made and revoked by the operator on API keys > MCP; no agent tool does either.",
  },
  summary:
    "Admin > Communications > MCP: how a coding harness such as Claude Code, Codex, Cursor or VS Code connects to this " +
    "installation over MCP. It shows the one server address (this installation's address followed by /mcp) with a copy " +
    "button, then two steps: 1, one line of setup per harness, with <key> where the harness key goes (Claude Code, " +
    "Codex, Cursor, VS Code, any MCP client over HTTP, and mcp-remote for clients that only run local servers); 2, a " +
    "setup prompt to paste into the harness, which has it call the setup tool, save the Easy skill where it says, and " +
    "say what it can do. Then what a harness can do, tool by tool and grouped by what its key allows, what Act as you " +
    "means, how Easy leaves work for a harness, and the Easy skill itself to copy or download by hand. Keys are made " +
    "on API keys > MCP.",
  context:
    "A harness key is shown in full once, in the dialog that creates it, which has the same two steps with the key " +
    "already filled in. Act as you is off by default: with it on, the harness's chat messages carry the operator's " +
    "authority, so agents may use owner-only tools for it. Easy never starts or pushes to a harness: the operator " +
    "starts the harness and tells it to connect to Easy and watch, and it reads its inbox and answers in the same chat. " +
    "The setup prompt has the harness keep its skill current by itself, and checking for a newer skill is optional.",
  skills: ["ui-mcp"],
  panel: {
    title: "MCP",
    placeholder: "Ask about connecting a harness…",
  },
  prompts: [
    {
      id: "connect-a-harness",
      label: "Help me connect my harness",
      prompt:
        "Help me connect my coding harness to Easy: which key to make, what to paste where, and how to check it worked.",
    },
  ],
});

/** Each scope a key can be given, with the tools it opens, in the order the key dialog offers them. */
const TOOLS_BY_SCOPE = [
  {
    scope: MCP_ANY_SCOPE,
    label: "Every key",
    hint: "Needs nothing ticked.",
    tools: MCP_TOOL_SUMMARIES.filter((tool) => tool.scope === MCP_ANY_SCOPE),
  },
  ...MCP_SCOPE_CHOICES.map((choice) => ({
    scope: choice.scope,
    label: choice.label,
    hint: choice.hint,
    tools: MCP_TOOL_SUMMARIES.filter((tool) => tool.scope === choice.scope),
  })),
];

function Section({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <section className="space-y-3" aria-labelledby={id}>
      <h2 id={id} className="text-base font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function KeysLink({ children }: { children: ReactNode }) {
  return (
    <Link to={HARNESS_KEYS_PATH} className="underline underline-offset-2 hover:text-foreground">
      {children}
    </Link>
  );
}

export default function Mcp() {
  useAssistDefinition(MCP_ASSIST_DEF, "page");
  const gw = useGateway();
  // The origin the runtime answers on, as the LLM Endpoints page builds its
  // URLs; the page's own origin when the gateway has not said.
  const origin = gw.httpBaseUrl || window.location.origin;
  const serverUrl = mcpEndpointUrl(origin);
  const skillHref = `data:text/markdown;charset=utf-8,${encodeURIComponent(HARNESS_SKILL_TEXT)}`;

  return (
    <PageShell>
      <div className="space-y-8" data-assist-surface="Admin › MCP">
        <PageHeader
          icon={TerminalSquare}
          title="MCP"
          titleAction={
            <AssistExplainButton
              prompt="Explain how a coding harness connects to Easy over MCP, what it can do here, and what I should keep in mind."
              title="Help with MCP"
            />
          }
          description="Connect a coding harness such as Claude Code, Codex or Cursor to Easy. It can then read your chats, talk to your agents and take on work they leave for it, as a contact of its own."
          actions={
            <Button asChild size="sm" className="h-8 text-xs">
              <Link to={HARNESS_KEYS_PATH}>
                <KeyRound aria-hidden="true" />
                Create a key: API keys → MCP
              </Link>
            </Button>
          }
        />

        <Section title="Server address" id="mcp-server-address">
          <div className="flex items-center gap-1">
            <code
              className="min-w-0 flex-1 truncate rounded bg-muted/60 px-2 py-1.5 font-mono text-xs"
              title={serverUrl}
              data-mcp-server-url
            >
              {serverUrl}
            </code>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              title="Copy server address"
              aria-label="Copy server address"
              onClick={() => copyText(serverUrl, "Server address")}
            >
              <Copy aria-hidden="true" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Every harness connects here over HTTP, with a key of its own sent as a bearer token. Make one on{" "}
            <KeysLink>API keys → MCP</KeysLink>; the dialog that creates it shows these same steps with the key
            already in.
          </p>
        </Section>

        <Section title="1. Add the server" id="mcp-add-server">
          <p className="text-xs text-muted-foreground">
            Put your key where it says <code className="font-mono">{HARNESS_KEY_PLACEHOLDER}</code>.
          </p>
          <HarnessConnectList origin={origin} token={HARNESS_KEY_PLACEHOLDER} />
        </Section>

        <Section title="2. Paste this prompt into your harness" id="mcp-setup-prompt">
          <p className="text-xs text-muted-foreground">
            The harness sets itself up: it asks Easy who it is here, saves the Easy skill where its own harness
            keeps skills, and tells you what it can do. It keeps the skill up to date the same way.
          </p>
          <HarnessSetupPromptBox origin={origin} />
        </Section>

        <Section title="What a harness can do" id="mcp-capabilities">
          <p className="text-xs text-muted-foreground">
            You choose what each key may do when you create it, and the harness sees only the tools its key allows.
          </p>
          <div className="divide-y divide-border border-y border-border" data-mcp-capabilities>
            {TOOLS_BY_SCOPE.map((group) => (
              <div key={group.scope} className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-4" data-mcp-scope={group.scope}>
                <div className="sm:w-48 sm:shrink-0">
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
            <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:gap-4" data-mcp-scope="mcp.owner">
              <div className="sm:w-48 sm:shrink-0">
                <div className="text-sm font-medium text-foreground">Act as you</div>
                <div className="text-xs text-muted-foreground">Off unless you tick it. Needs Chat.</div>
              </div>
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                With it on, agents treat the harness's messages with your authority, owner-only tools included.
                Without it, what the harness says is shown as its own and never carries your authority. Turn it on
                only for a harness you trust as yourself.
              </p>
            </div>
          </div>
        </Section>

        <Section title="Work Easy leaves for a harness" id="mcp-inbox">
          <p className="text-sm text-muted-foreground">
            Your agents can message a harness the way they message any contact. Start your harness and tell it to{" "}
            <span className="font-medium text-foreground">connect to Easy and watch</span>: it reads its inbox and
            answers in the same chat. Easy never starts a harness or reaches into it; the harness looks when it
            chooses.
          </p>
        </Section>

        <Section title="The Easy skill" id="mcp-skill">
          <p className="text-xs text-muted-foreground">
            The setup prompt has the harness save this itself. To do it by hand, save it as{" "}
            <code className="font-mono">{HARNESS_SKILL_FILE_NAME}</code> in the folder your harness reads.
            {HARNESS_SKILL_VERSION ? <> This is version {HARNESS_SKILL_VERSION}.</> : null}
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
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm" className="h-8 text-xs">
              <a href={skillHref} download={HARNESS_SKILL_FILE_NAME}>
                <Download aria-hidden="true" />
                Download {HARNESS_SKILL_FILE_NAME}
              </a>
            </Button>
          </div>
          <CopyBlock
            label="The Easy skill"
            hint={HARNESS_SKILL_VERSION ? `version ${HARNESS_SKILL_VERSION}` : undefined}
            text={HARNESS_SKILL_TEXT}
            copyWhat="Easy skill"
            wrap
          />
        </Section>
      </div>
    </PageShell>
  );
}
