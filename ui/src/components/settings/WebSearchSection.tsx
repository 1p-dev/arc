import { Loader2 } from "lucide-react";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Agent Models > Web Search: the search providers the web_search tool uses, as
// two lists (routable model lists plan, phase 4). The upper list is the order
// they are tried in: the first that can serve searches, and when it fails the
// next does and the answer says so. The lower list is never picked by itself.
// Rows and the order are the runtime's (`models.purposes`, `web-search`:
// `lists`); a move writes both lists (`routing.kind.set`), and Reset returns the
// default order. Every search provider runs on its provider's one connection
// from the Providers page, so a provider that cannot serve says why in that
// connection's words. A provider that needs no key (DuckDuckGo) is a row like
// the others, last by default.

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
    "Admin → Agent Models → Web Search: the search providers the web_search tool uses, in two lists. The " +
    "routable list is the order they are tried in: the first that can serve searches, and when it fails the " +
    "next does and the answer says so. The Not routable list is never picked by itself. Each search provider " +
    "runs on its provider's connection from the Providers page; one that cannot serve (not connected, " +
    "switched off, connected only by a sign-in) is greyed out with the reason.",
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
  const lists = purposes?.purposes["web-search"].lists;

  return (
    <section className="space-y-4" aria-labelledby="web-search-heading">
      <div>
        <h2 id="web-search-heading" className="text-lg font-semibold">
          Web search
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The search providers your agents search the web with. The first one in the routable list that can serve
          searches, and when it fails the next one does and the answer says so. Each search provider runs on the
          connection of the provider behind it: connect that provider once on the Providers page and its search
          comes with it.
        </p>
      </div>
      {loading && !purposes ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <KindLists
          kind="web-search"
          lists={lists}
          refresh={refresh}
          what="the web search providers"
          routableHint="Tried first to last. The first that can serve searches, and the next takes over when it fails."
          notRoutableHint="Never picked by itself or as a failover."
        />
      )}
    </section>
  );
}
