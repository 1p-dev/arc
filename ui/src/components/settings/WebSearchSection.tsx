import { useCallback, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { testAccount } from "@/gateway/accountTest";
import { type PurposeListRow, useModelPurposes } from "@/gateway/modelPurposesApi";
import { accountTestState } from "@/components/account-test/account-test-state";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import { testAnswered } from "@/components/routing-list/test-state";
import type { TestState } from "@/components/routing-list/types";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Agent Models > Web Search: the search providers the web_search tool uses, on
// the routing list (the routing experience, section 05, frame 3): "Right now",
// then the providers used automatically in the order they are tried (the first
// that can serve searches, and when it fails the next does and the answer says
// so), the line, and the providers used only when a call names them. Rows,
// places and order are the runtime's (`models.purposes`, `web-search`: `lists`);
// a drag writes the order and a move across the line one switch (`KindLists`).
// Every search provider runs on its provider's one connection from the Providers
// page; a provider that was never connected has no row. A provider that needs
// no key (DuckDuckGo) is a row like the others, last by default. A row that
// runs on an account has Test, the Accounts page's own (`providers.testAccount`,
// on the account that would serve): Brave's 1-result search, Tavily's usage,
// a chat with Google's cheapest model, and its answer on the row's status line.

const WEB_SEARCH_ASSIST_DEF = defineAssist({
  id: "settings-models-web-search",
  title: "Web Search",
  coverage: {
    level: "partial",
    notes:
      "The assistant searches the web with its web_search tool; ordering the search providers on this tab is " +
      "the operator's choice.",
  },
  summary:
    "Admin → Agent Models → Web Search: the search providers the web_search tool uses. Right now names the " +
    "one that would search now. Used automatically is the order they are tried in: the first that can serve " +
    "searches, and when it fails the next does and the answer says so. Only when you pick it is never used by " +
    "itself. Each search provider runs on its provider's connection from the Accounts page; a provider that " +
    "was never connected has no row, and one that cannot serve (switched off, connected only by a sign-in) " +
    "is greyed with the fix.",
  skills: ["ui-models"],
  panel: {
    autoOpen: true,
    title: "Web Search",
    placeholder: "Ask about web search…",
    greeting: "I can search the web for you, or explain which search provider and model your agents use.",
  },
  prompts: [
    {
      id: "pick-web-search",
      label: "Which web search should I use?",
      prompt:
        "Help me choose how my agents search the web, from the search providers I have connected: what each is " +
        "good at, and what it costs.",
    },
  ],
});

export function WebSearchSection() {
  useAssistDefinition(WEB_SEARCH_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  // Each row's last Test, by the row's key (the search provider's id).
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const test = useCallback(
    async (row: PurposeListRow) => {
      setTests((prev) => ({ ...prev, [row.key]: { status: "testing" } }));
      let outcome: TestState;
      try {
        outcome = accountTestState(await testAccount(gw, { provider: row.provider }));
      } catch (err) {
        outcome = { status: "fail", title: "The test could not run", message: err instanceof Error ? err.message : String(err) };
      }
      setTests((prev) => ({ ...prev, [row.key]: outcome }));
    },
    [gw],
  );

  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }
  return (
    <section className="space-y-6" aria-label="Web search providers">
      <ListScopeNote scope="web-search">
        A search that names its provider uses that provider, and the Tavily and Firecrawl tools use their own accounts
        whatever this order says.
      </ListScopeNote>
      <KindLists
        kind="web-search"
        lists={purposes?.purposes["web-search"].lists}
        loading={loading && !purposes}
        refresh={refresh}
        what="the web search providers"
        use="Web search"
        label="Web search providers"
        rightNowEmpty="Nothing searches. Connect a search provider on the Accounts page, or move one up."
        // Only a row that runs on an account has one to test; a row whose account cannot serve says why instead.
        renderControls={(row) =>
          row.accountKind && (row.usable || row.ignored) ? (
            <TestButton label={`Test ${row.name}`} state={tests[row.key]} onTest={() => void test(row)} />
          ) : null
        }
        renderStatus={(row) => {
          const state = tests[row.key];
          return testAnswered(state) ? <TestResult state={state} /> : null;
        }}
      />
    </section>
  );
}
