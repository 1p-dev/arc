import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useConnectedModels, useModelList } from "@/monitors/hooks";
import { collapseProviderRows, providerRow } from "@/components/modelProviders";
import { accountKindFor } from "@/lib/providerAccountKind";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import {
  ModelChoiceList,
  type ModelChoiceGroup,
  type ModelChoicePick,
} from "@/components/settings/model-lists/ModelChoiceList";
import {
  choiceKey,
  patchConfig,
  purposeGroups,
  saveErrorText,
  savedProvider,
  selectedChoice,
} from "@/components/settings/model-lists/purposes";
import { imagesTabPath, IMAGES_PAGE_LABEL, type ImagesTab } from "@/components/settings/image-tabs";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Image Models has two tabs, one list each, and each list writes the setting
// the runtime reads:
// - Generation: `agents.defaults.imageGenerationModel` (a `provider/model`
//   ref), which the image_generate tool reads;
// - Vision (image understanding): `agents.defaults.imageModel`, the model the
//   image tool and images sent to a chat model that cannot see are described
//   with. Its rows, default and saved choice are the runtime's
//   (`models.purposes`, `image-description`).
interface ConfigPayload {
  config?: {
    agents?: {
      defaults?: {
        imageGenerationModel?: string | { primary?: string };
      };
    };
  };
}

function resolveCurrentRef(value: string | { primary?: string } | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.trim() || null;
  return value.primary?.trim() || null;
}

function splitRef(ref: string | null): { provider: string; id: string } | null {
  if (!ref) return null;
  const slash = ref.indexOf("/");
  return slash > 0 ? { provider: ref.slice(0, slash), id: ref.slice(slash + 1) } : null;
}

// One definition per tab, each registered by the list it describes, so the
// assistant answers about the tab that is open.
const PANEL = { autoOpen: true, title: IMAGES_PAGE_LABEL, placeholder: "Ask about image models…" } as const;

const GENERATION_ASSIST_DEF = defineAssist({
  id: "settings-images",
  title: `${IMAGES_PAGE_LABEL}: Generation`,
  coverage: {
    level: "partial",
    notes:
      "The assistant generates images and can recommend image models; choosing the default on this tab is the " +
      "operator's pick (one config setting). Generating is a tool, not this page.",
  },
  summary:
    "Admin → Image Models → Generation: the default model the image-generation tool creates images with, plus " +
    "an Automatic option. Providers not connected are greyed out with the reason. The model that describes " +
    `images an agent is sent is on the Vision tab (${imagesTabPath("vision")}). The assistant generates images and ` +
    "recommends models with its tools; setting the default here is the operator's pick.",
  skills: ["ui-images"],
  panel: {
    ...PANEL,
    greeting: "I can generate an image, or help you pick which model creates them by default.",
  },
  prompts: [
    {
      id: "pick-image-model",
      label: "Which image model should I use?",
      prompt:
        "Help me choose a default image-generation model from the ones I have connected -- what each is " +
        "good at, and the cost trade-off.",
    },
    {
      id: "generate-image",
      label: "Generate an image",
      mode: "draft",
      prompt: "Generate an image for me: ",
    },
  ],
});

const VISION_ASSIST_DEF = defineAssist({
  id: "settings-images-vision",
  title: `${IMAGES_PAGE_LABEL}: Vision`,
  coverage: {
    level: "partial",
    notes:
      "The assistant describes images and can recommend a model for it; choosing the default on this tab is the " +
      "operator's pick (one config setting). Describing is a tool, not this page.",
  },
  summary:
    "Admin → Image Models → Vision: the model that describes an image an agent is sent when its chat model " +
    "cannot see it, and that the image tool uses, plus an Automatic option. Providers not connected are greyed " +
    `out with the reason. The model that creates images is on the Generation tab (${imagesTabPath("generation")}). ` +
    "The assistant describes images and recommends models with its tools; setting the default here is the " +
    "operator's pick.",
  skills: ["ui-images"],
  panel: {
    ...PANEL,
    greeting: "I can describe an image, or help you pick which model describes them by default.",
  },
  prompts: [
    {
      id: "pick-image-understanding-model",
      label: "Which model should describe images?",
      prompt:
        "Help me choose the model that describes images my agents are sent, from the ones I have connected, " +
        "and explain when my chat model reads an image itself instead.",
    },
  ],
});

/**
 * The open tab's list. The page (`pages/admin/AdminImages.tsx`) owns the
 * address, the strip and the header, whose description is the tab's
 * explanation, so the lists carry no heading of their own. Only the open tab
 * is mounted.
 */
export function ImagesSection({ tab }: { tab: ImagesTab }) {
  return (
    <Tabs value={tab} className="w-full">
      <TabsContent value="generation" className="mt-0">
        <ImageGenerationList />
      </TabsContent>
      <TabsContent value="vision" className="mt-0">
        <ImageUnderstandingList />
      </TabsContent>
    </Tabs>
  );
}

function Loading() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
    </div>
  );
}

/**
 * Generation: the catalogue's image-generation rows of every provider,
 * greyed out where the provider is not connected, plus the rows of a connected
 * provider the catalogue does not curate (a custom or discovered endpoint, whose
 * models carry no capabilities), all shown and marked imported so the operator
 * can pick the one that creates images.
 */
function ImageGenerationList() {
  useAssistDefinition(GENERATION_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const { models, loading: modelsLoading } = useModelList();
  // The accounts behind each provider, for the kind beside its name ("API",
  // "Subscription" or "Included"), read as the model pickers read them.
  const { providers: connectedProviders } = useConnectedModels();
  const providerRows = useMemo(() => collapseProviderRows(connectedProviders), [connectedProviders]);
  const [currentRef, setCurrentRef] = useState<string | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [saving, setSaving] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (status !== "connected") return;
    setLoadingConfig(true);
    try {
      const res = await gw.request("config.get", {});
      if (res.ok) {
        const payload = res.payload as ConfigPayload;
        setCurrentRef(resolveCurrentRef(payload.config?.agents?.defaults?.imageGenerationModel));
      }
    } finally {
      setLoadingConfig(false);
    }
  }, [gw, status]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const groups = useMemo<ModelChoiceGroup[]>(() => {
    const curatedProviders = new Set(
      models.filter((m) => m.capabilities && Object.keys(m.capabilities).length > 0).map((m) => m.provider),
    );
    const byProvider = new Map<string, ModelChoiceGroup>();
    for (const m of models) {
      const curatedImage = m.capabilities?.image === "native";
      const imported = !curatedProviders.has(m.provider) && m.connected === true;
      if (!curatedImage && !imported) continue;
      const accountKind = accountKindFor(providerRow(providerRows, m.provider));
      const group = byProvider.get(m.provider) ?? {
        provider: m.provider,
        rows: [],
        usable: m.connected === true,
        unusableText: "Not connected.",
        ...(accountKind ? { accountKind } : {}),
      };
      group.rows.push({
        id: m.id,
        name: m.name,
        ...(m.releasedAt ? { releasedAt: m.releasedAt } : {}),
        ...(m.description ? { description: m.description } : m.tagline ? { tagline: m.tagline } : {}),
        ...(m.recommended ? { recommended: true } : {}),
        ...(imported ? { warning: "Imported / uncurated. Pick this only if it generates images." } : {}),
      });
      byProvider.set(m.provider, group);
    }
    // Connected providers first, each keeping the catalogue's order.
    const all = [...byProvider.values()];
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [models, providerRows]);

  const apply = useCallback(
    async (pick: ModelChoicePick | null) => {
      const ref = pick ? choiceKey(pick.group.provider, pick.row.id) : null;
      setSaving(ref ?? "automatic");
      try {
        await patchConfig(gw, { agents: { defaults: { imageGenerationModel: ref } } });
        setCurrentRef(ref);
        toast.success(ref ? `Image model set to ${pick?.row.name ?? ref}` : "Image model set to automatic");
      } catch (err) {
        toast.error(saveErrorText("the image model", err));
      } finally {
        setSaving(null);
      }
    },
    [gw],
  );

  return (
    <section className="space-y-4" aria-label="Image generation">
      {modelsLoading || loadingConfig ? (
        <Loading />
      ) : (
        <ModelChoiceList
          label="Image generation models"
          groups={groups}
          selected={splitRef(currentRef)}
          automatic={{ title: "Automatic", description: "Let the tool pick a connected image provider for you." }}
          onPick={(pick) => void apply(pick)}
          saving={saving}
          empty={
            <>
              No image-capable models are available yet. Connect an image-capable provider under Admin &gt;
              Providers, then return here.
            </>
          }
        />
      )}
    </section>
  );
}

/**
 * Vision (image understanding): the rows `models.purposes` offers for `image-description`
 * (chat models that take images, from providers the runtime can describe
 * images with), the catalogue's default per provider, and the saved choice.
 */
function ImageUnderstandingList() {
  useAssistDefinition(VISION_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const [saving, setSaving] = useState<string | null>(null);
  const answer = purposes?.purposes["image-description"];
  const groups = useMemo(() => {
    const all = purposeGroups(answer);
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);
  const saved = savedProvider(answer);

  const apply = useCallback(
    async (pick: ModelChoicePick | null) => {
      const ref = pick ? choiceKey(pick.group.provider, pick.row.id) : null;
      setSaving(ref ?? "automatic");
      try {
        // The primary only, so any fallbacks set by hand stay; Automatic clears the setting.
        await patchConfig(gw, { agents: { defaults: { imageModel: ref ? { primary: ref } : null } } });
        await refresh();
        toast.success(
          pick ? `Images will be described with ${pick.row.name}` : "Image understanding set to automatic",
        );
      } catch (err) {
        toast.error(saveErrorText("the image understanding model", err));
      } finally {
        setSaving(null);
      }
    },
    [gw, refresh],
  );

  return (
    <section className="space-y-4" aria-label="Vision">
      {answer?.custom ? (
        <Notice>
          <NoticeText>
            This installation lists its own image models in its config (tools.media.image). Those describe images
            sent in chat first; the choice here still sets the image tool's model.
          </NoticeText>
        </Notice>
      ) : null}
      {saved?.current?.status === "not-offered" ? (
        <Notice tone="warning" accent>
          <NoticeText>
            The saved model {saved.current.saved} is no longer offered for this. Pick another, or choose Automatic.
          </NoticeText>
        </Notice>
      ) : null}
      {loading && !purposes ? (
        <Loading />
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <ModelChoiceList
          label="Image understanding models"
          groups={groups}
          selected={selectedChoice(answer)}
          automatic={{
            title: "Automatic",
            description:
              "Use the chat model's own provider when it can describe images, else the first connected provider that can.",
          }}
          onPick={(pick) => void apply(pick)}
          saving={saving}
          empty={
            <>
              No provider that describes images is available yet. Connect one under Admin &gt; Providers, then
              return here.
            </>
          }
        />
      )}
    </section>
  );
}
