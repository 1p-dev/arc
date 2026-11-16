import { useCallback, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { KeyRound, TerminalSquare } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { SignedConnections } from "@/components/mcp/SignedConnections";
import { Button } from "@/components/ui/button";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useGateway } from "@/gateway/hooks";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import { HARNESS_KEYS_PATH, MCP_PAGE_PATH, mcpEndpointUrl } from "@/lib/harnessConnect";
import {
  chosenKeyWithoutSecret,
  NEW_KEY_CHOICE,
  UNSAVED_HARNESS_KEY_WARNING,
  useHarnessKeyChoice,
  useLiveHarnessKeys,
} from "@/lib/harnessKeys";
import { MCP_DEFAULT_TAB, MCP_TAB_LABELS, MCP_TAB_SLUGS, MCP_TABS, mcpTabForHash, type McpTab } from "@/lib/mcpTabs";
import { useTabRoute } from "@/lib/tab-routes";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { McpAccessTab } from "./mcp/McpAccessTab";
import { MCP_ASSIST_DEF } from "./mcp/mcp-assist";
import { McpHarnessesTab } from "./mcp/McpHarnessesTab";
import { McpPermissionsTab } from "./mcp/McpPermissionsTab";
import { McpWatchTab } from "./mcp/McpWatchTab";

/**
 * Admin > Communications > MCP, in five tabs, each its own route
 * (`lib/mcpTabs`; Frank, 2026-11-15: "it's too much in one place").
 *
 * The first four are the inbound side: a coding harness (Claude Code, Codex,
 * Cursor, VS Code, or any MCP client) reaching this instance
 * (private-repo/1p/plans/easy-mcp/PLAN.md).
 *
 * - Access: the server address and the key, created, or chosen and pasted or
 *   reissued. The page holds the choice and the secret in memory, never in
 *   browser storage, and keeps both while the operator moves between tabs,
 *   since this component stays mounted across them. A key chosen with no
 *   secret held (an existing one) shows on Harnesses by name, saying so, with
 *   a field to paste the secret and a way to make a new key.
 * - Harnesses: one prompt that has the harness do everything itself, or the
 *   lines to do it by hand, all with the key filled in; then the Player One
 *   skill and the config for clients that run only local servers.
 * - Watch: the line that has the harness take up work Player One leaves for it.
 * - Permissions: what each permission a key carries lets the harness do.
 *
 * Signed connections (`components/mcp/SignedConnections`) is the outbound
 * side: the services this installation signs its requests to with its own
 * identity. Old links into the one-page layout carried a section's hash
 * (`#signed-connections`, `#mcp-step-key`), which lands on its tab. The page
 * is instance-wide, so it ignores the project scope.
 */

/** The page's one line. */
const MCP_PAGE_DESCRIPTION =
  "Connect coding harnesses such as Claude Code to this instance, and let its agents sign in to outside services and their MCP servers.";

export default function Mcp() {
  useAssistDefinition(MCP_ASSIST_DEF, "page");
  const { tab, routeFor } = useTabRoute<McpTab>({
    basePath: MCP_PAGE_PATH,
    tabs: MCP_TABS,
    defaultTab: MCP_DEFAULT_TAB,
    slugs: MCP_TAB_SLUGS,
  });
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  const gw = useGateway();
  // The origin the runtime answers on, as the LLM Endpoints page builds its
  // URLs; the page's own origin when the gateway has not said.
  const origin = gw.httpBaseUrl || window.location.origin;
  const { keys, refresh } = useLiveHarnessKeys();
  const keyChoice = useHarnessKeyChoice();
  // A key just made or reissued lives only on this page until it is copied.
  useUnsavedChangesWarning(keyChoice.unsavedKey, UNSAVED_HARNESS_KEY_WARNING);
  // Set by Choose a key on another tab, so Access puts the focus on the key's dropdown.
  const [focusKey, setFocusKey] = useState(false);
  const keyFocused = useCallback(() => setFocusKey(false), []);

  // An old link to a section of the one-page layout lands on that section's tab.
  const hashTab = pathname === MCP_PAGE_PATH ? mcpTabForHash(hash) : null;
  if (hashTab) return <Navigate to={routeFor(hashTab)} replace />;

  const goTo = (next: McpTab) => navigate(routeFor(next));

  const stickyHeader = (
    <ResponsiveTabHeader role="navigation" aria-label="MCP sections">
      {MCP_TABS.map((value) => (
        <ResponsiveTab key={value} active={tab === value} onClick={() => goTo(value)}>
          {MCP_TAB_LABELS[value]}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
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
          description={MCP_PAGE_DESCRIPTION}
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
      <div data-mcp-page data-mcp-tab={tab} data-assist-surface={`Admin › MCP › ${MCP_TAB_LABELS[tab]}`}>
        {tab === "access" ? (
          <McpAccessTab
            serverUrl={mcpEndpointUrl(origin)}
            keys={keys}
            choice={keyChoice}
            onKeysChanged={refresh}
            focusKey={focusKey}
            onKeyFocused={keyFocused}
            onNext={() => goTo("harnesses")}
          />
        ) : tab === "harnesses" ? (
          <McpHarnessesTab
            origin={origin}
            held={keyChoice.held}
            chosen={chosenKeyWithoutSecret(keyChoice, keys)}
            revealed={keyChoice.revealed}
            onKeyCopied={keyChoice.markHeldCopied}
            onNeedKey={() => {
              setFocusKey(true);
              goTo("access");
            }}
            onPasted={(token) => {
              const record = chosenKeyWithoutSecret(keyChoice, keys);
              if (record) keyChoice.hold({ record, token, how: "pasted" });
            }}
            onNewKey={() => {
              keyChoice.setChoice(NEW_KEY_CHOICE);
              setFocusKey(true);
              goTo("access");
            }}
          />
        ) : tab === "watch" ? (
          <McpWatchTab />
        ) : tab === "permissions" ? (
          <McpPermissionsTab />
        ) : (
          <SignedConnections />
        )}
      </div>
    </PageShell>
  );
}
