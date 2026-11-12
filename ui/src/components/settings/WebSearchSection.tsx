import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes, type PurposeProvider } from "@/gateway/modelPurposesApi";
import { resolveProviderFamily } from "@/components/modelProviders";
import { ModelChoiceList, type ModelChoicePick } from "@/components/settings/model-lists/ModelChoiceList";
import {
  patchConfig,
  purposeGroups,
  saveErrorText,
  savedProvider,
  selectedChoice,
  settingProviderId,
} from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Agent Models > Web Search: which search provider the web_search tool uses,
// shown as the model each search provider runs on (one row per provider: the
// catalogue marks a single web-search model for each). A pick writes
// `tools.web.search.provider`; Automatic clears it, and the tool then takes the
// first search provider whose connection can serve. Every search provider runs
// on its provider's one connection from the Providers page, so a provider that
// cannot serve says why in that connection's words. A search service that runs
// no model of its own (Brave, Kimi, Tavily and the like) is never a row; when it
// is the one in use, the page says so.

const WEB_SEARCH_ASSIST_DEF = defineAssist({
  id: "settings-models-web-search",
  title: "Web Search",
  coverage: {
    level: "partial",
    notes:
      "The assistant searches the web with its web_search tool; choosing which provider and model the tool uses " +
      "is the operator's pick on this tab (one config setting).",
  },
  summary:
    "Admin → Agent Models → Web Search: pick the model the web_search tool searches with, one per search " +
    "provider that runs a model, or Automatic (the first connected search provider). Each search provider " +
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

function providerLabel(provider: PurposeProvider): string {
  return provider.label ?? resolveProviderFamily(provider.provider).label;
}

export function WebSearchSection() {
  useAssistDefinition(WEB_SEARCH_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const [saving, setSaving] = useState<string | null>(null);
  const answer = purposes?.purposes["web-search"];
  const groups = useMemo(() => {
    const all = purposeGroups(answer);
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);

  // The search provider in effect, and the one the config names, by their setting ids.
  const bySetting = useMemo(
    () => new Map((answer?.providers ?? []).map((provider) => [settingProviderId(provider), provider])),
    [answer],
  );
  const configured = answer?.configured ? bySetting.get(answer.configured) : undefined;
  const active = answer?.active ? bySetting.get(answer.active) : undefined;
  const configuredWithoutModel = configured && configured.rows.length === 0 ? configured : undefined;
  const saved = savedProvider(answer);
  const selected = selectedChoice(answer);

  const apply = useCallback(
    async (pick: ModelChoicePick | null) => {
      const provider = pick ? answer?.providers.find((entry) => entry.provider === pick.group.provider) : undefined;
      const setting = provider ? settingProviderId(provider) : null;
      setSaving(pick ? `${pick.group.provider}/${pick.row.id}` : "automatic");
      try {
        await patchConfig(gw, { tools: { web: { search: { provider: setting } } } });
        await refresh();
        toast.success(pick && provider ? `Web search set to ${providerLabel(provider)}` : "Web search set to automatic");
      } catch (err) {
        toast.error(saveErrorText("the web search provider", err));
      } finally {
        setSaving(null);
      }
    },
    [answer, gw, refresh],
  );

  return (
    <section className="space-y-4" aria-labelledby="web-search-heading">
      <div>
        <h2 id="web-search-heading" className="text-lg font-semibold">
          Web search
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The model your agents search the web with. Each search provider runs one model, so picking a model picks
          its provider. Each search provider runs on the connection of the provider behind it: connect that provider
          once on the Providers page and its search comes with it.
        </p>
      </div>
      {configuredWithoutModel ? (
        <Notice>
          <NoticeText>
            Web search uses {providerLabel(configuredWithoutModel)}, a search service that runs no model of its own.
            Pick a model below to search with it instead, or choose Automatic.
          </NoticeText>
        </Notice>
      ) : null}
      {saved?.current?.status === "not-offered" ? (
        <Notice tone="warning" accent>
          <NoticeText>
            {providerLabel(saved)} searches with {saved.current.saved}, set by hand in the config, which the
            catalogue does not list for web search.
          </NoticeText>
        </Notice>
      ) : null}
      {loading && !purposes ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <ModelChoiceList
          label="Web search models"
          groups={groups}
          selected={selected}
          automatic={{
            title: "Automatic",
            selected: selected === null && !configuredWithoutModel,
            description: active
              ? `The first connected search provider. Now: ${providerLabel(active)}.`
              : "The first connected search provider.",
          }}
          onPick={(pick) => void apply(pick)}
          saving={saving}
          empty={<>No search provider that runs a model is available here yet.</>}
        />
      )}
    </section>
  );
}
