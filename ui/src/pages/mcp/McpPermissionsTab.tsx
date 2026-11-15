import type { ReactNode } from "react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { MCP_MODEL_LABEL, MCP_OWNER_LABEL, MCP_SCOPE_CHOICES } from "@/lib/apiKeyScopes";
import { MCP_TAB_DESCRIPTIONS } from "@/lib/mcpTabs";
import { MCP_ANY_SCOPE, MCP_TOOL_SUMMARIES } from "@/lib/mcpTools";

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
    // A scope that opens no tool of its own (the model scope) has its own row below.
  })).filter((group) => group.tools.length > 0),
];

/** One permission: its name and what it needs on the left, what it opens on the right (under it on a phone). */
function PermissionRow({ scope, label, hint, children }: { scope: string; label: string; hint: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5 px-4 py-3.5 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-4 sm:px-5" data-mcp-scope={scope}>
      <div>
        <div className="text-sm font-semibold text-foreground">{label}</div>
        <div className="text-xs text-muted-foreground">{hint}</div>
      </div>
      <div className="min-w-0 text-xs text-muted-foreground">{children}</div>
    </div>
  );
}

/** Admin › MCP › Permissions: what each permission a harness key can carry lets the harness do. */
export function McpPermissionsTab() {
  return (
    <section aria-labelledby="mcp-permissions-heading" className="space-y-5" data-assist-surface="Admin › MCP › Permissions">
      <SectionHeader
        headingId="mcp-permissions-heading"
        title="What a harness can do"
        testId="mcp-permissions-header"
        description={MCP_TAB_DESCRIPTIONS.permissions}
      />
      <div className={SECTION_LIST_CLASS} data-mcp-capabilities>
        {TOOLS_BY_SCOPE.map((group) => (
          <PermissionRow key={group.scope} scope={group.scope} label={group.label} hint={group.hint}>
            <ul className="space-y-1">
              {group.tools.map((tool) => (
                <li key={tool.name}>
                  <code className="font-mono text-foreground">{tool.name}</code> · {tool.what}
                </li>
              ))}
            </ul>
          </PermissionRow>
        ))}
        <PermissionRow scope="mcp.model" label={MCP_MODEL_LABEL} hint="Off unless you turn it on. Needs Chat.">
          <p>
            A message that is only <code className="font-mono text-foreground">/model provider/model</code> sets the model
            of a chat the harness started or was given, and <code className="font-mono text-foreground">/model</code> alone
            reads it. Player One answers with one line in the chat. No other command in a message is run.
          </p>
        </PermissionRow>
        <PermissionRow scope="mcp.owner" label={MCP_OWNER_LABEL} hint="Off unless you turn it on. Needs Chat.">
          <p>
            Agents treat the harness&rsquo;s messages with your authority, owner-only tools included. Without it, what the
            harness says is shown as its own and never carries your authority. Turn it on only for a harness you trust as
            yourself.
          </p>
        </PermissionRow>
      </div>
    </section>
  );
}
