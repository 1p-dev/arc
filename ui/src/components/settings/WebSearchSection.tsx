import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { KindLists } from "@/components/settings/model-lists/KindLists";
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
// no key (DuckDuckGo) is a row like the others, last by default.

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
    "itself. Each search provider runs on its provider's connection from the Providers page; a provider that " +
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
  const { purposes, loading, error, refresh } = useModelPurposes();

  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }
  return (
    <section className="space-y-6" aria-label="Web search providers">
      <KindLists
        kind="web-search"
        lists={purposes?.purposes["web-search"].lists}
        loading={loading && !purposes}
        refresh={refresh}
        what="the web search providers"
        use="Web search"
        label="Web search providers"
        rightNowEmpty="Nothing searches right now. Connect a search provider on the Providers page, or move one up."
      />
    </section>
  );
}
